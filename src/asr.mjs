import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import sherpa_onnx from 'sherpa-onnx-node';
import { CONFIG, DEFAULT_SETTINGS } from './config.mjs';

const VAD_WINDOW = 512;

function findFile(dir, regex) {
  if (!existsSync(dir)) return '';
  const entries = readdirSync(dir);
  // Prefer int8 quantized file when both fp32 and int8 match
  const matches = entries.filter((f) => regex.test(f));
  if (matches.length === 0) return '';
  const int8 = matches.find((f) => /\.int8\.onnx$/i.test(f));
  return path.join(dir, int8 || matches[0]);
}

function normalizeDraftText(raw) {
  let text = (raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const hasLatin = /[A-Z]/.test(text);
  const hasLower = /[a-z]/.test(text);
  if (hasLatin && !hasLower) {
    text = text.toLowerCase();
    text = text.replace(/^([a-z])/, (_, c) => c.toUpperCase());
    text = text.replace(/\bi\b/g, 'I').replace(/\bi'([a-z]+)/g, (_, s) => `I'${s}`);
  }
  return text;
}

function cleanAsrText(raw) {
  return (raw || '')
    .replace(/<\|[^|]+\|>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeLangTag(rawLang) {
  const cleaned = (rawLang || '').replace(/[<|>]/g, '').trim().toLowerCase();
  if (cleaned === 'en' || cleaned === 'english') return 'en';
  if (cleaned === 'zh' || cleaned === 'yue' || cleaned === 'chinese') return 'zh';
  return cleaned || '';
}

function isMeaningfulSpeech(text) {
  if (!text) return false;
  return /[\u4e00-\u9fffA-Za-z0-9]/.test(text);
}

function buildOfflineConfig(engine, direction) {
  const baseFeat = {
    sampleRate: CONFIG.sampleRate,
    featureDim: 80,
  };

  if (engine === 'qwen3') {
    const dir = CONFIG.paths.qwen3AsrDir;
    const convFrontend = findFile(dir, /^conv_frontend.*\.onnx$/i);
    const encoder = findFile(dir, /^encoder.*\.onnx$/i);
    const decoder = findFile(dir, /^decoder.*\.onnx$/i);
    const tokenizerDir = path.join(dir, 'tokenizer');
    const tokenizer = existsSync(tokenizerDir) ? tokenizerDir : dir;
    if (!convFrontend || !encoder || !decoder) {
      throw new Error(`Qwen3-ASR model files incomplete in ${dir}`);
    }
    return {
      featConfig: baseFeat,
      modelConfig: {
        qwen3Asr: {
          convFrontend,
          encoder,
          decoder,
          tokenizer,
          hotwords: '',
          maxTotalLen: 512,
          maxNewTokens: 160,
          temperature: 1e-6,
          topP: 0.8,
          seed: 42,
        },
        numThreads: CONFIG.asrOfflineThreads,
        provider: 'cpu',
        debug: 0,
      },
    };
  }

  if (engine === 'parakeet') {
    const dir = CONFIG.paths.parakeetDir;
    const encoder = findFile(dir, /^encoder.*\.onnx$/i);
    const decoder = findFile(dir, /^decoder.*\.onnx$/i);
    const joiner = findFile(dir, /^joiner.*\.onnx$/i);
    const tokens = path.join(dir, 'tokens.txt');
    if (!encoder || !decoder || !joiner || !existsSync(tokens)) {
      throw new Error(`Parakeet-TDT model files incomplete in ${dir}`);
    }
    return {
      featConfig: baseFeat,
      modelConfig: {
        transducer: { encoder, decoder, joiner },
        modelType: 'nemo_transducer',
        tokens,
        numThreads: CONFIG.asrOfflineThreads,
        provider: 'cpu',
        debug: 0,
      },
    };
  }

  // Default / fallback: SenseVoice-Small (now locks language when direction is fixed!)
  const sv = CONFIG.paths.senseVoiceDir;
  const model = findFile(sv, /^model.*\.onnx$/i);
  const tokens = path.join(sv, 'tokens.txt');
  if (!model || !existsSync(tokens)) {
    throw new Error(`SenseVoice model files incomplete in ${sv}`);
  }
  const svLang = direction === 'en2zh' ? 'en' : direction === 'zh2en' ? 'zh' : '';
  return {
    featConfig: baseFeat,
    modelConfig: {
      senseVoice: {
        model,
        language: svLang,
        useInverseTextNormalization: 1,
      },
      tokens,
      numThreads: CONFIG.asrOfflineThreads,
      provider: 'cpu',
      debug: 0,
    },
  };
}

export class DualAsrEngine extends EventEmitter {
  constructor() {
    super();
    this.onlineRecognizer = null;
    this.onlineStream = null;
    this.onlineModelName = '';

    this.offlineRecognizers = new Map(); // cache loaded offline recognizers by engine name
    this.activeEngine = DEFAULT_SETTINGS.asrEngine;
    this.switchingEngine = false;
    this.direction = DEFAULT_SETTINGS.direction;
    this.hotwords = '';

    this.vad = null;
    this.vadThreshold = DEFAULT_SETTINGS.vadThreshold;
    this.vadMinSilence = DEFAULT_SETTINGS.vadMinSilence;

    this.vadBuffer = new Float32Array(0);
    this.segmentId = 1;
    this.lastDraftText = '';
    this.silenceAfterDraftMs = 0;
    this.decodeChain = Promise.resolve();
    this.ready = false;
  }

  getAvailableEngines() {
    const engines = [];
    if (findFile(CONFIG.paths.qwen3AsrDir, /^encoder.*\.onnx$/i)) engines.push('qwen3');
    if (findFile(CONFIG.paths.parakeetDir, /^encoder.*\.onnx$/i)) engines.push('parakeet');
    if (findFile(CONFIG.paths.senseVoiceDir, /^model.*\.onnx$/i)) engines.push('sensevoice');
    return engines;
  }

  async init(initialEngine = DEFAULT_SETTINGS.asrEngine) {
    const t0 = Date.now();
    this._initOnlineStreamer();
    this._initVad();

    const available = this.getAvailableEngines();
    if (available.length === 0) {
      throw new Error('No offline ASR models found in models/. Run `npm run setup` first.');
    }
    const targetEngine = available.includes(initialEngine) ? initialEngine : available[0];
    await this.setEngine(targetEngine);

    this.ready = true;
    console.log(
      `[ASR] Ready in ${Date.now() - t0}ms (stream=${this.onlineModelName}, final=${this.activeEngine}, available=[${available.join(',')}])`
    );
  }

  _initOnlineStreamer() {
    // Prefer 2026 NVIDIA Nemotron 3.5 0.6B Multilingual Streaming (560ms, supports per-stream en/zh/auto);
    // fallback to 2023 Zipformer if not downloaded.
    let dir = CONFIG.paths.nemotronStreamDir;
    let name = 'nemotron-3.5-0.6b-streaming';
    let isNemotron = true;
    if (!findFile(dir, /^encoder.*\.onnx$/i)) {
      dir = CONFIG.paths.zipformerDir;
      name = 'zipformer-zh-en-2023';
      isNemotron = false;
    }

    const encoder = findFile(dir, /^encoder.*\.onnx$/i);
    const decoderEntries = existsSync(dir)
      ? readdirSync(dir).filter((f) => /^decoder.*\.onnx$/i.test(f))
      : [];
    const decoderFp = decoderEntries.find((f) => !/\.int8\.onnx$/i.test(f));
    const decoder = decoderEntries.length ? path.join(dir, decoderFp || decoderEntries[0]) : '';
    const joiner = findFile(dir, /^joiner.*\.onnx$/i);
    const tokens = path.join(dir, 'tokens.txt');

    if (!encoder || !decoder || !joiner || !existsSync(tokens)) {
      throw new Error(`Streaming ASR model files incomplete in ${dir}`);
    }

    const modelConfig = {
      transducer: { encoder, decoder, joiner },
      tokens,
      numThreads: CONFIG.asrOnlineThreads,
      provider: 'cpu',
      debug: 0,
    };

    this.onlineRecognizer = new sherpa_onnx.OnlineRecognizer({
      featConfig: {
        sampleRate: CONFIG.sampleRate,
        featureDim: 80,
      },
      modelConfig,
      decodingMethod: 'greedy_search',
      enableEndpoint: 1,
      rule1MinTrailingSilence: 2.2,
      rule2MinTrailingSilence: 0.9,
      rule3MinUtteranceLength: 15,
    });
    this.onlineStream = this.onlineRecognizer.createStream();
    this.isNemotronStream = isNemotron;
    this.onlineModelName = name;
    this._syncOnlineStreamLang();
  }

  _initVad() {
    this.vad = new sherpa_onnx.Vad(
      {
        sileroVad: {
          model: CONFIG.paths.vadModel,
          threshold: this.vadThreshold,
          minSilenceDuration: this.vadMinSilence,
          minSpeechDuration: 0.22,
          windowSize: VAD_WINDOW,
          maxSpeechDuration: 8.5,
        },
        sampleRate: CONFIG.sampleRate,
        numThreads: 1,
        provider: 'cpu',
        debug: 0,
      },
      60
    );
    this.vadBuffer = new Float32Array(0);
  }

  async setEngine(engine) {
    const available = this.getAvailableEngines();
    if (!available.includes(engine)) {
      throw new Error(`ASR engine "${engine}" is not installed (available: ${available.join(', ')})`);
    }
    if (this.offlineRecognizers.has(engine)) {
      this.activeEngine = engine;
      if (engine === 'sensevoice') this._syncSenseVoiceLang();
      return;
    }

    this.switchingEngine = true;
    const t0 = Date.now();
    try {
      const cfg = buildOfflineConfig(engine, this.direction);
      const rec = await sherpa_onnx.OfflineRecognizer.createAsync(cfg);
      this.offlineRecognizers.set(engine, rec);
      this.activeEngine = engine;
      console.log(`[ASR] Loaded offline engine "${engine}" in ${Date.now() - t0}ms`);
    } finally {
      this.switchingEngine = false;
    }
  }

  setDirection(direction) {
    if (this.direction === direction) return;
    this.direction = direction;
    this._syncSenseVoiceLang();
    this._syncOnlineStreamLang();
  }

  _syncOnlineStreamLang() {
    if (!this.isNemotronStream || !this.onlineStream) return;
    const lang = this.direction === 'en2zh' ? 'en' : this.direction === 'zh2en' ? 'zh' : 'auto';
    try {
      this.onlineStream.setOption('language', lang);
    } catch {
      // ignore if stream doesn't support language option
    }
  }

  setHotwords(hotwordsStr) {
    this.hotwords = (hotwordsStr || '').trim();
  }

  updateVad({ threshold, minSilenceDuration }) {
    const nextThr = Math.max(0.15, Math.min(0.65, Number(threshold ?? this.vadThreshold)));
    const nextSil = Math.max(0.35, Math.min(1.4, Number(minSilenceDuration ?? this.vadMinSilence)));
    if (
      Math.abs(nextThr - this.vadThreshold) < 0.005 &&
      Math.abs(nextSil - this.vadMinSilence) < 0.005
    ) {
      return;
    }
    this.vadThreshold = nextThr;
    this.vadMinSilence = nextSil;
    if (this.vad) {
      this._initVad();
      console.log(`[ASR] VAD updated: threshold=${nextThr.toFixed(2)}, minSilence=${nextSil.toFixed(2)}s`);
    }
  }

  _resetOnlineStream() {
    this.onlineRecognizer.reset(this.onlineStream);
    this._syncOnlineStreamLang();
    this.lastDraftText = '';
    this.silenceAfterDraftMs = 0;
  }

  _syncSenseVoiceLang() {
    const rec = this.offlineRecognizers.get('sensevoice');
    if (!rec) return;
    try {
      const cfg = buildOfflineConfig('sensevoice', this.direction);
      rec.setConfig(cfg);
    } catch (err) {
      console.warn('[ASR] Failed to update SenseVoice language hint:', err.message);
    }
  }

  /**
   * Feed 16kHz mono Float32Array samples from microphone.
   * @param {Float32Array} samples
   */
  pushAudio(samples) {
    if (!this.ready || !samples || samples.length === 0) return;

    // 1. Run Silero VAD first (exact 512-sample windows) so completed segments finalize cleanly
    const combined = new Float32Array(this.vadBuffer.length + samples.length);
    combined.set(this.vadBuffer, 0);
    combined.set(samples, this.vadBuffer.length);

    let offset = 0;
    while (offset + VAD_WINDOW <= combined.length) {
      this.vad.acceptWaveform(combined.subarray(offset, offset + VAD_WINDOW));
      offset += VAD_WINDOW;
    }
    this.vadBuffer = combined.slice(offset);

    const finalizedCount = this._drainVadSegments();
    const speechActive = this.vad.isDetected();

    // 2. Fast streaming channel for <150ms live preview
    if (finalizedCount === 0) {
      this.onlineStream.acceptWaveform({
        sampleRate: CONFIG.sampleRate,
        samples,
      });
      while (this.onlineRecognizer.isReady(this.onlineStream)) {
        this.onlineRecognizer.decode(this.onlineStream);
      }
      if (speechActive) {
        const rawDraft = this.onlineRecognizer.getResult(this.onlineStream).text;
        const draftText = normalizeDraftText(rawDraft);
        const nonTrivial =
          /[\u4e00-\u9fff]/.test(draftText) || draftText.replace(/[^A-Za-z0-9]/g, '').length >= 2;

        if (draftText && draftText !== this.lastDraftText && nonTrivial) {
          this.lastDraftText = draftText;
          this.silenceAfterDraftMs = 0;
          this.emit('draft', {
            id: this.segmentId,
            text: draftText,
          });
        }
      }
    }

    // Auto-clear orphan drafts or idle streamer drift after prolonged silence
    if (!speechActive) {
      this.silenceAfterDraftMs += Math.round((samples.length / CONFIG.sampleRate) * 1000);
      if (this.lastDraftText && this.silenceAfterDraftMs >= 1400) {
        const orphanId = this.segmentId++;
        this._resetOnlineStream();
        this.emit('discard', { id: orphanId });
      } else if (!this.lastDraftText && this.silenceAfterDraftMs >= 2000) {
        this._resetOnlineStream();
      }
    } else {
      this.silenceAfterDraftMs = 0;
    }
  }

  flush() {
    if (!this.ready) return;
    if (this.vadBuffer.length > 0) {
      const padded = new Float32Array(VAD_WINDOW);
      padded.set(this.vadBuffer);
      this.vad.acceptWaveform(padded);
      this.vadBuffer = new Float32Array(0);
    }
    this.vad.flush();
    this._drainVadSegments();
    if (this.lastDraftText) {
      this.emit('discard', { id: this.segmentId++ });
    }
    this._resetOnlineStream();
  }

  reset() {
    if (!this.ready) return;
    this.vad.reset();
    this.vadBuffer = new Float32Array(0);
    this._resetOnlineStream();
  }

  /**
   * Decode a standalone 16kHz Float32Array clip directly using the specified (or active) offline engine.
   */
  async transcribeOffline(samples, sampleRate = CONFIG.sampleRate, engineName = this.activeEngine, hotwords = this.hotwords) {
    if (!this.offlineRecognizers.has(engineName)) {
      await this.setEngine(engineName);
    }
    const rec = this.offlineRecognizers.get(engineName);
    const t0 = Date.now();
    const stream = rec.createStream();
    if (engineName === 'qwen3' && hotwords) {
      try {
        stream.setOption('hotwords', hotwords);
      } catch {
        // ignore if unsupported
      }
    }
    stream.acceptWaveform({ sampleRate, samples });
    const res = await rec.decodeAsync(stream);
    const text = cleanAsrText(res.text);
    const lang = engineName === 'parakeet' ? 'en' : normalizeLangTag(res.lang);
    return {
      engine: engineName,
      text,
      lang,
      asrMs: Date.now() - t0,
    };
  }

  _drainVadSegments() {
    let count = 0;
    while (!this.vad.isEmpty()) {
      count++;
      // enableExternalBuffer = false copies samples into V8 memory before pop()
      const seg = this.vad.front(false);
      this.vad.pop();

      const segId = this.segmentId++;
      const fallbackDraft = this.lastDraftText;

      this._resetOnlineStream();

      const audioSamples = seg.samples;
      const durationMs = Math.round((audioSamples.length / CONFIG.sampleRate) * 1000);
      const engineAtSubmit = this.activeEngine;
      const hotwordsAtSubmit = this.hotwords;

      // Notify server immediately so any stale draft translation is aborted before offline ASR uses the CPU
      this.emit('finalizing', { id: segId });

      // Keep finalization strictly ordered on worker threads without blocking event loop
      this.decodeChain = this.decodeChain
        .then(async () => {
          const rec = this.offlineRecognizers.get(engineAtSubmit);
          if (!rec) return;
          const t0 = Date.now();
          const stream = rec.createStream();
          if (engineAtSubmit === 'qwen3' && hotwordsAtSubmit) {
            try {
              stream.setOption('hotwords', hotwordsAtSubmit);
            } catch {
              // ignore
            }
          }
          stream.acceptWaveform({
            sampleRate: CONFIG.sampleRate,
            samples: audioSamples,
          });
          const res = await rec.decodeAsync(stream);
          const asrMs = Date.now() - t0;
          const text = cleanAsrText(res.text);
          const lang = engineAtSubmit === 'parakeet' ? 'en' : normalizeLangTag(res.lang);

          if (isMeaningfulSpeech(text)) {
            this.emit('final', {
              id: segId,
              text,
              lang,
              engine: engineAtSubmit,
              durationMs,
              asrMs,
            });
          } else if (fallbackDraft) {
            this.emit('discard', { id: segId });
          }
        })
        .catch((err) => {
          console.error(`[ASR] ${engineAtSubmit} decode error:`, err);
          if (fallbackDraft) {
            this.emit('final', {
              id: segId,
              text: fallbackDraft,
              lang: '',
              engine: 'draft-fallback',
              durationMs,
              asrMs: 0,
            });
          }
        });
    }
    return count;
  }
}
