import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { CONFIG, DEFAULT_SETTINGS, PUBLIC_DIR } from './config.mjs';
import { DualAsrEngine } from './asr.mjs';
import { LocalTranslator, extractGlossaryHotwords } from './translator.mjs';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const MAX_HISTORY = 500;

function getLanUrls(port) {
  const preferred = [];
  const other = [];
  const nets = os.networkInterfaces();
  for (const [name, list] of Object.entries(nets)) {
    const isVirtual = /vEthernet|WSL|Docker|VMware|VirtualBox|Clash|Meta|Mihomo|Tailscale|ZeroTier/i.test(name);
    for (const info of list || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('169.254.') || info.address.startsWith('198.18.')) continue;
      const url = `http://${info.address}:${port}`;
      if (!isVirtual && (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(info.address))) {
        preferred.push(url);
      } else {
        other.push(url);
      }
    }
  }
  return [...preferred, ...other];
}

function formatSrtTime(ms) {
  const clamped = Math.max(0, Math.round(ms));
  const h = String(Math.floor(clamped / 3_600_000)).padStart(2, '0');
  const m = String(Math.floor((clamped % 3_600_000) / 60_000)).padStart(2, '0');
  const s = String(Math.floor((clamped % 60_000) / 1000)).padStart(2, '0');
  const msPart = String(clamped % 1000).padStart(3, '0');
  return `${h}:${m}:${s},${msPart}`;
}

function formatTranscriptExport(history, format, sessionStartMs) {
  const finals = history.filter((item) => item.status === 'final' || item.translation);
  if (format === 'srt') {
    return finals
      .map((item, idx) => {
        const startOffset = Math.max(0, (item.ts || sessionStartMs) - sessionStartMs - (item.durationMs || 2000));
        const endOffset = Math.max(startOffset + 1200, (item.ts || sessionStartMs) - sessionStartMs);
        const lines = [item.translation || '', item.source || ''].filter(Boolean).join('\n');
        return `${idx + 1}\n${formatSrtTime(startOffset)} --> ${formatSrtTime(endOffset)}\n${lines}\n`;
      })
      .join('\n');
  }
  return finals
    .map((item) => {
      const t = new Date(item.ts || Date.now()).toLocaleTimeString('zh-CN', { hour12: false });
      return `[${t}]\n${item.source}\n${item.translation}\n`;
    })
    .join('\n');
}

async function verifyRequiredFiles() {
  const required = [CONFIG.paths.vadModel];
  if (!CONFIG.llamaBaseUrl) {
    required.push(CONFIG.paths.llamaServer, CONFIG.paths.mtModel);
  }
  const missing = [];
  for (const p of required) {
    try {
      const s = await stat(p);
      if (!s.isFile() || s.size === 0) missing.push(p);
    } catch {
      missing.push(p);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing required local models/binaries:\n  - ${missing.join('\n  - ')}\nRun \`npm run setup\` first.`
    );
  }
}

function shouldTriggerDraftMt(prevText, nextText, elapsedMs) {
  const prev = (prevText || '').trim();
  const next = (nextText || '').trim();
  if (!next || next === prev) return false;
  if (!prev) {
    const cjk = (next.match(/[\u4e00-\u9fff]/g) || []).length;
    const words = next.split(/\s+/).filter(Boolean).length;
    return cjk >= 3 || words >= 2 || next.length >= 6;
  }
  if (elapsedMs < 420) return false;
  const deltaLen = Math.abs(next.length - prev.length);
  return deltaLen >= 3 || elapsedMs >= 950;
}

export async function createAppServer({ skipModelCheck = false } = {}) {
  if (!skipModelCheck) {
    await verifyRequiredFiles();
  }

  const asr = new DualAsrEngine();
  const translator = new LocalTranslator();

  const state = {
    settings: { ...DEFAULT_SETTINGS },
    history: [],
    activeDraft: null,
    audioOwner: null,
    capturing: false,
    engineLoading: false,
    sessionStartMs: Date.now(),
    manualSeq: 100_000,
    metrics: {
      lastAsrMs: 0,
      lastTtftMs: 0,
      lastMtMs: 0,
    },
  };

  let lastDraftMtId = 0;
  let lastDraftMtText = '';
  let lastDraftMtAt = 0;

  const wss = new WebSocketServer({ noServer: true });

  function broadcast(payload) {
    const msg = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(msg);
      }
    }
  }

  function upsertHistory(entry) {
    const idx = state.history.findIndex((h) => h.id === entry.id);
    if (idx >= 0) {
      state.history[idx] = { ...state.history[idx], ...entry };
    } else {
      state.history.push(entry);
      if (state.history.length > MAX_HISTORY) {
        state.history.shift();
      }
    }
  }

  function getRecentContext(excludeId) {
    if (!state.settings.useContext) return '';
    const recent = state.history
      .filter((h) => h.id !== excludeId && h.status === 'final' && h.source)
      .slice(-3)
      .map((h) => h.source);
    return recent.join(' ');
  }

  // Wire ASR -> Translator -> WebSocket broadcast
  asr.on('draft', ({ id, text }) => {
    if (state.settings.paused) return;
    const prevTranslation = state.activeDraft?.id === id ? state.activeDraft.translation : '';
    const segment = {
      id,
      status: 'draft',
      source: text,
      // In accentStableMode, hold back noisy draft translation and wait for high-accuracy finalizer
      translation: state.settings.accentStableMode ? '' : prevTranslation,
      ts: Date.now(),
    };
    state.activeDraft = segment;
    broadcast({ type: 'segment', segment });

    if (state.settings.accentStableMode) return;

    const elapsed = id === lastDraftMtId ? Date.now() - lastDraftMtAt : Infinity;
    const prevMtSrc = id === lastDraftMtId ? lastDraftMtText : '';
    if (shouldTriggerDraftMt(prevMtSrc, text, elapsed)) {
      lastDraftMtId = id;
      lastDraftMtText = text;
      lastDraftMtAt = Date.now();
      translator.scheduleDraft({
        id,
        text,
        direction: state.settings.direction,
        glossary: state.settings.glossary,
        meetingContext: state.settings.meetingContext,
        accentRepair: state.settings.accentRepair,
        onDelta: ({ translation, srcLang, targetLang, ttftMs }) => {
          if (state.activeDraft?.id !== id || state.settings.accentStableMode) return;
          state.activeDraft.translation = translation;
          state.activeDraft.srcLang = srcLang;
          state.activeDraft.targetLang = targetLang;
          state.metrics.lastTtftMs = ttftMs;
          broadcast({ type: 'segment', segment: state.activeDraft });
        },
        onDone: ({ translation, srcLang, targetLang, ttftMs, mtMs }) => {
          if (state.activeDraft?.id !== id || state.settings.accentStableMode) return;
          state.activeDraft.translation = translation;
          state.activeDraft.srcLang = srcLang;
          state.activeDraft.targetLang = targetLang;
          state.metrics.lastTtftMs = ttftMs;
          state.metrics.lastMtMs = mtMs;
          broadcast({ type: 'segment', segment: state.activeDraft, metrics: state.metrics });
        },
      });
    }
  });

  asr.on('finalizing', () => {
    // Free CPU P-cores immediately for high-accuracy offline ASR (Qwen3-ASR / Parakeet)
    translator.abortDraft();
  });

  asr.on('final', ({ id, text, lang, engine, durationMs, asrMs }) => {
    const prevTranslation =
      !state.settings.accentStableMode && state.activeDraft?.id === id
        ? state.activeDraft.translation
        : '';
    if (state.activeDraft?.id === id) {
      state.activeDraft = null;
    }

    const entry = {
      id,
      status: 'refining',
      source: text,
      translation: prevTranslation,
      srcLang: lang,
      asrEngine: engine,
      ts: Date.now(),
      durationMs,
      asrMs,
    };
    state.metrics.lastAsrMs = asrMs;
    upsertHistory(entry);
    broadcast({ type: 'segment', segment: entry, metrics: state.metrics });

    translator.scheduleFinal({
      id,
      text,
      langHint: lang,
      direction: state.settings.direction,
      glossary: state.settings.glossary,
      meetingContext: state.settings.meetingContext,
      accentRepair: state.settings.accentRepair,
      contextText: getRecentContext(id),
      onDelta: ({ translation, srcLang, targetLang, ttftMs }) => {
        entry.translation = translation;
        entry.srcLang = srcLang;
        entry.targetLang = targetLang;
        state.metrics.lastTtftMs = ttftMs;
        upsertHistory(entry);
        broadcast({ type: 'segment', segment: entry, metrics: state.metrics });
      },
      onDone: ({ translation, srcLang, targetLang, ttftMs, mtMs }) => {
        entry.status = 'final';
        entry.translation = translation;
        entry.srcLang = srcLang;
        entry.targetLang = targetLang;
        entry.mtMs = mtMs;
        state.metrics.lastTtftMs = ttftMs;
        state.metrics.lastMtMs = mtMs;
        upsertHistory(entry);
        broadcast({ type: 'segment', segment: entry, metrics: state.metrics });
      },
      onError: () => {
        entry.status = 'final';
        upsertHistory(entry);
        broadcast({ type: 'segment', segment: entry });
      },
    });
  });

  asr.on('discard', ({ id }) => {
    if (state.activeDraft?.id === id) {
      state.activeDraft = null;
      broadcast({ type: 'discard', id });
    }
  });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;

      if (pathname === '/') {
        res.writeHead(302, { Location: '/control' });
        res.end();
        return;
      }

      if (pathname === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: asr.ready && translator.ready,
            asrReady: asr.ready,
            mtReady: translator.ready,
            activeAsrEngine: asr.activeEngine,
            availableAsrEngines: asr.getAvailableEngines(),
            onlineModelName: asr.onlineModelName,
            capturing: state.capturing,
            clients: wss.clients.size,
            lanUrls: getLanUrls(CONFIG.port),
            metrics: state.metrics,
          })
        );
        return;
      }

      if (pathname === '/api/export') {
        const format = url.searchParams.get('format') === 'srt' ? 'srt' : 'txt';
        const content = formatTranscriptExport(state.history, format, state.sessionStartMs);
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': `attachment; filename="IMTtrans-${stamp}.${format}"`,
        });
        res.end(content);
        return;
      }

      let relPath = pathname;
      if (relPath === '/control') relPath = '/control.html';
      else if (relPath === '/display') relPath = '/display.html';

      const targetPath = path.resolve(PUBLIC_DIR, `.${relPath}`);
      if (!targetPath.startsWith(PUBLIC_DIR)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      const data = await readFile(targetPath);
      const ext = path.extname(targetPath);
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(data);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        res.writeHead(404);
        res.end('Not Found');
      } else {
        res.writeHead(500);
        res.end('Internal Server Error');
      }
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    ws.send(
      JSON.stringify({
        type: 'init',
        settings: state.settings,
        history: state.history.slice(-100),
        activeDraft: state.activeDraft,
        capturing: state.capturing,
        asrReady: asr.ready,
        mtReady: translator.ready,
        engineLoading: state.engineLoading,
        availableAsrEngines: asr.getAvailableEngines(),
        onlineModelName: asr.onlineModelName,
        lanUrls: getLanUrls(CONFIG.port),
        metrics: state.metrics,
      })
    );

    ws.on('message', async (data, isBinary) => {
      if (isBinary) {
        if (ws !== state.audioOwner || state.settings.paused) return;
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        const sampleCount = Math.floor(buf.byteLength / 2);
        if (sampleCount === 0) return;
        const view = new Int16Array(buf.buffer, buf.byteOffset, sampleCount);
        const f32 = new Float32Array(sampleCount);
        for (let i = 0; i < sampleCount; i++) {
          f32[i] = view[i] / 32768;
        }
        asr.pushAudio(f32);
        return;
      }

      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === 'claim_audio') {
        if (state.audioOwner && state.audioOwner !== ws && state.audioOwner.readyState === 1) {
          state.audioOwner.send(JSON.stringify({ type: 'release_audio' }));
        }
        state.audioOwner = ws;
        state.capturing = true;
        if (state.history.length === 0) state.sessionStartMs = Date.now();
        asr.reset();
        broadcast({ type: 'capture_state', capturing: true });
      } else if (msg.type === 'stop_audio') {
        if (state.audioOwner === ws) {
          asr.flush();
          state.audioOwner = null;
          state.capturing = false;
          broadcast({ type: 'capture_state', capturing: false });
        }
      } else if (msg.type === 'update_settings' && msg.patch && typeof msg.patch === 'object') {
        const prevPaused = state.settings.paused;
        const prevEngine = state.settings.asrEngine;
        const prevDirection = state.settings.direction;
        const prevGlossary = state.settings.glossary;

        for (const key of Object.keys(DEFAULT_SETTINGS)) {
          if (Object.prototype.hasOwnProperty.call(msg.patch, key)) {
            state.settings[key] = msg.patch[key];
          }
        }

        if (state.settings.direction !== prevDirection) {
          asr.setDirection(state.settings.direction);
        }
        if (state.settings.glossary !== prevGlossary) {
          asr.setHotwords(extractGlossaryHotwords(state.settings.glossary));
        }
        if (
          Object.prototype.hasOwnProperty.call(msg.patch, 'vadThreshold') ||
          Object.prototype.hasOwnProperty.call(msg.patch, 'vadMinSilence')
        ) {
          asr.updateVad({
            threshold: state.settings.vadThreshold,
            minSilenceDuration: state.settings.vadMinSilence,
          });
        }
        if (!prevPaused && state.settings.paused) {
          asr.flush();
        }

        broadcast({ type: 'settings', settings: state.settings });

        // Hot-switch ASR engine asynchronously if changed
        if (state.settings.asrEngine !== prevEngine) {
          const requested = state.settings.asrEngine;
          state.engineLoading = true;
          broadcast({ type: 'engine_status', engineLoading: true, activeAsrEngine: asr.activeEngine });
          try {
            await asr.setEngine(requested);
            state.settings.asrEngine = asr.activeEngine;
          } catch (err) {
            console.error('[ASR] Engine switch failed:', err.message);
            state.settings.asrEngine = asr.activeEngine;
          } finally {
            state.engineLoading = false;
            broadcast({
              type: 'engine_status',
              engineLoading: false,
              activeAsrEngine: asr.activeEngine,
              settings: state.settings,
            });
          }
        }
      } else if (msg.type === 'clear') {
        translator.cancelAll();
        asr.reset();
        state.history = [];
        state.activeDraft = null;
        state.sessionStartMs = Date.now();
        broadcast({ type: 'clear' });
      } else if (msg.type === 'test_text' && typeof msg.text === 'string' && msg.text.trim()) {
        const id = ++state.manualSeq;
        const text = msg.text.trim();
        const entry = {
          id,
          status: 'refining',
          source: text,
          translation: '',
          ts: Date.now(),
          durationMs: 2000,
          asrMs: 0,
        };
        upsertHistory(entry);
        broadcast({ type: 'segment', segment: entry });
        translator.scheduleFinal({
          id,
          text,
          direction: state.settings.direction,
          glossary: state.settings.glossary,
          meetingContext: state.settings.meetingContext,
          accentRepair: state.settings.accentRepair,
          contextText: getRecentContext(id),
          onDelta: ({ translation, srcLang, targetLang, ttftMs }) => {
            entry.translation = translation;
            entry.srcLang = srcLang;
            entry.targetLang = targetLang;
            state.metrics.lastTtftMs = ttftMs;
            upsertHistory(entry);
            broadcast({ type: 'segment', segment: entry, metrics: state.metrics });
          },
          onDone: ({ translation, srcLang, targetLang, ttftMs, mtMs }) => {
            entry.status = 'final';
            entry.translation = translation;
            entry.srcLang = srcLang;
            entry.targetLang = targetLang;
            entry.mtMs = mtMs;
            state.metrics.lastTtftMs = ttftMs;
            state.metrics.lastMtMs = mtMs;
            upsertHistory(entry);
            broadcast({ type: 'segment', segment: entry, metrics: state.metrics });
          },
          onError: () => {
            entry.status = 'final';
            upsertHistory(entry);
            broadcast({ type: 'segment', segment: entry });
          },
        });
      }
    });

    ws.on('close', () => {
      if (state.audioOwner === ws) {
        asr.flush();
        state.audioOwner = null;
        state.capturing = false;
        broadcast({ type: 'capture_state', capturing: false });
      }
    });
  });

  async function start() {
    await Promise.all([
      asr.init(state.settings.asrEngine),
      translator.start(),
    ]);
    state.settings.asrEngine = asr.activeEngine;
    asr.setDirection(state.settings.direction);
    asr.setHotwords(extractGlossaryHotwords(state.settings.glossary));

    await new Promise((resolve) => server.listen(CONFIG.port, CONFIG.host, resolve));
    const lan = getLanUrls(CONFIG.port);
    console.log(`\n================================================`);
    console.log(`  IMTtrans 实时会议翻译已就绪 (纯本机 CPU)`);
    console.log(`  ASR 引擎       : ${asr.onlineModelName} + ${asr.activeEngine}`);
    console.log(`  控制台 Control : http://localhost:${CONFIG.port}/control`);
    console.log(`  大屏端 Display : http://localhost:${CONFIG.port}/display`);
    if (lan.length > 0) {
      console.log(`  局域网遥控     : ${lan[0]}/control`);
    }
    console.log(`================================================\n`);
  }

  function stop() {
    translator.stop();
    wss.close();
    server.close();
  }

  return { server, wss, asr, translator, state, start, stop };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const app = await createAppServer();
  const shutdown = () => {
    console.log('\n[IMTtrans] Shutting down cleanly...');
    app.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await app.start();
}
