import { spawn } from 'node:child_process';
import { CONFIG } from './config.mjs';

export function detectSourceLang(text, langHint = '') {
  if (langHint === 'en' || langHint === 'zh') return langHint;
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  if (cjk === 0 && latin > 0) return 'en';
  if (latin === 0 && cjk > 0) return 'zh';
  return cjk / Math.max(1, cjk + latin) >= 0.25 ? 'zh' : 'en';
}

export function resolveTargetLang(direction, text, langHint = '') {
  if (direction === 'en2zh') return { srcLang: 'en', targetName: '中文', targetCode: 'zh' };
  if (direction === 'zh2en') return { srcLang: 'zh', targetName: '英语', targetCode: 'en' };
  const detected = detectSourceLang(text, langHint);
  return detected === 'zh'
    ? { srcLang: 'zh', targetName: '英语', targetCode: 'en' }
    : { srcLang: 'en', targetName: '中文', targetCode: 'zh' };
}

export function parseGlossary(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const pairs = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = trimmed.split(/\s*(?:=>|->|=|:|：|\t)\s*/);
    if (parts.length >= 2 && parts[0] && parts[1]) {
      pairs.push([parts[0].trim(), parts.slice(1).join(' ').trim()]);
    } else if (trimmed) {
      // Allow single-term lines as ASR hotwords (mapped to themselves if needed)
      pairs.push([trimmed, trimmed]);
    }
  }
  return pairs.slice(0, 40);
}

/**
 * Extract unique source terms from glossary for ASR hotword biasing (e.g. Qwen3-ASR hotwords).
 */
export function extractGlossaryHotwords(raw) {
  const pairs = parseGlossary(raw);
  const terms = [...new Set(pairs.map(([src]) => src).filter(Boolean))];
  return terms.join(', ');
}

export function buildHyMtPrompt({
  text,
  targetName,
  glossaryPairs = [],
  contextText = '',
  meetingContext = '',
  accentRepair = false,
}) {
  const parts = [];
  // Keep s === d entries too (e.g. "PayNow => PayNow") so brand/product names stay untranslated
  const effectiveGlossary = glossaryPairs.filter(([s, d]) => s && d);

  // Keep fixed meeting prefix (glossary + meeting background + accent repair instruction)
  // at the very top so llama-server KV prompt cache hits it on every sentence.
  if (effectiveGlossary.length > 0) {
    parts.push('参考下面的翻译：');
    for (const [src, dst] of effectiveGlossary) {
      parts.push(`${src} 翻译成 ${dst}`);
    }
  }

  const bgLines = [];
  if (meetingContext && meetingContext.trim()) {
    bgLines.push(meetingContext.trim());
  }
  if (accentRepair) {
    bgLines.push(
      `待翻译文本来自实时会议语音识别，可能包含口音导致的同音误词、吞音或漏词，请结合语境理解真实含义后译为自然流畅的${targetName}。`
    );
  }
  if (contextText && contextText.trim()) {
    bgLines.push(`前文内容（仅供理解语境，不要翻译前文）：${contextText.trim()}`);
  }

  if (bgLines.length > 0) {
    parts.push(`【背景信息】\n${bgLines.join('\n')}`);
    parts.push(
      `请结合背景信息将以下文本翻译为 ${targetName}，注意只需要输出翻译后的结果，不要额外解释：\n\n【待翻译文本】\n${text}`
    );
  } else {
    parts.push(
      `将以下文本翻译为 ${targetName}，注意只需要输出翻译后的结果，不要额外解释：\n\n${text}`
    );
  }
  return parts.join('\n\n');
}

function cleanTranslation(raw) {
  return (raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^【?译文】?\s*[:：]?\s*/i, '')
    .trim();
}

export class LocalTranslator {
  constructor() {
    this.proc = null;
    this.ready = false;
    this.external = Boolean(CONFIG.llamaBaseUrl);
    this.baseUrl = CONFIG.llamaBaseUrl || `http://127.0.0.1:${CONFIG.llamaPort}`;

    // Single-slot priority scheduler: finals always preempt drafts
    this.finalQueue = [];
    this.pendingDraft = null;
    this.activeJob = null; // { kind: 'final'|'draft', id, startedAt, abort }
    this.running = false;
  }

  async start() {
    if (this.ready) return;
    const t0 = Date.now();
    const stderrTail = [];
    let exitedEarly = null;

    if (this.external) {
      console.log(`[MT] Connecting to external llama-server at ${this.baseUrl} ...`);
    } else if (!this.proc) {
      const args = [
        '-m', CONFIG.paths.mtModel,
        '--host', '127.0.0.1',
        '--port', String(CONFIG.llamaPort),
        '-t', String(CONFIG.mtThreads),
        '-tb', String(CONFIG.mtBatchThreads),
        '-c', '2048',
        '-np', '1',
        '-ngl', '0',
        '--jinja',
        '--cache-prompt',
        '--reasoning', 'off',
        '--no-webui',
      ];

      console.log(`[MT] Launching llama-server (${CONFIG.mtThreads}/${CONFIG.mtBatchThreads} CPU threads) on port ${CONFIG.llamaPort} ...`);
      this.proc = spawn(CONFIG.paths.llamaServer, args, {
        cwd: CONFIG.paths.llamaBinDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const captureLog = (chunk) => {
        const line = chunk.toString('utf8').trim();
        if (!line) return;
        stderrTail.push(line);
        if (stderrTail.length > 20) stderrTail.shift();
      };
      this.proc.stdout.on('data', captureLog);
      this.proc.stderr.on('data', captureLog);

      this.proc.on('exit', (code, signal) => {
        this.ready = false;
        this.proc = null;
        exitedEarly = `code=${code} signal=${signal}`;
      });
    }

    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (exitedEarly) {
        throw new Error(`llama-server exited early (${exitedEarly}):\n${stderrTail.join('\n')}`);
      }
      try {
        const res = await fetch(`${this.baseUrl}/health`);
        if (res.ok) {
          this.ready = true;
          console.log(`[MT] Hy-MT3-1.8B ready in ${Date.now() - t0}ms (${this.baseUrl})`);
          return;
        }
      } catch {
        // Still booting
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    this.stop();
    throw new Error(`llama-server startup timed out (${this.baseUrl}):\n${stderrTail.join('\n')}`);
  }

  stop() {
    this.cancelAll();
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
    this.ready = false;
  }

  cancelAll() {
    this.finalQueue = [];
    this.pendingDraft = null;
    if (this.activeJob) {
      this.activeJob.abort.abort();
      this.activeJob = null;
    }
  }

  abortDraft() {
    this.pendingDraft = null;
    if (this.activeJob && this.activeJob.kind === 'draft') {
      this.activeJob.abort.abort();
    }
  }

  scheduleDraft(job) {
    if (!this.ready) return;
    this.pendingDraft = job;
    if (
      this.activeJob &&
      this.activeJob.kind === 'draft' &&
      (this.activeJob.id !== job.id || Date.now() - this.activeJob.startedAt > 300)
    ) {
      this.activeJob.abort.abort();
    }
    this._pump();
  }

  scheduleFinal(job) {
    if (!this.ready) return;
    if (this.pendingDraft && this.pendingDraft.id === job.id) {
      this.pendingDraft = null;
    }
    this.finalQueue.push(job);
    if (this.activeJob && this.activeJob.kind === 'draft') {
      this.activeJob.abort.abort();
    }
    this._pump();
  }

  async translateOnce({
    text,
    direction = 'en2zh',
    langHint = '',
    glossary = '',
    contextText = '',
    meetingContext = '',
    accentRepair = false,
  }) {
    const { srcLang, targetName, targetCode } = resolveTargetLang(direction, text, langHint);
    const prompt = buildHyMtPrompt({
      text,
      targetName,
      glossaryPairs: parseGlossary(glossary),
      contextText,
      meetingContext,
      accentRepair,
    });
    const t0 = Date.now();
    let ttftMs = 0;
    const translated = await this._streamCompletion(prompt, text.length, new AbortController().signal, () => {
      if (!ttftMs) ttftMs = Date.now() - t0;
    });
    return {
      text: translated,
      srcLang,
      targetLang: targetCode,
      ttftMs: ttftMs || Date.now() - t0,
      totalMs: Date.now() - t0,
    };
  }

  async _pump() {
    if (this.running || !this.ready) return;
    this.running = true;
    try {
      while (this.finalQueue.length > 0 || this.pendingDraft) {
        let kind;
        let job;
        if (this.finalQueue.length > 0) {
          kind = 'final';
          job = this.finalQueue.shift();
        } else {
          kind = 'draft';
          job = this.pendingDraft;
          this.pendingDraft = null;
        }

        const abort = new AbortController();
        this.activeJob = { kind, id: job.id, startedAt: Date.now(), abort };
        const t0 = Date.now();
        let ttftMs = 0;

        try {
          const { srcLang, targetName, targetCode } = resolveTargetLang(
            job.direction,
            job.text,
            job.langHint
          );
          const prompt = buildHyMtPrompt({
            text: job.text,
            targetName,
            glossaryPairs: parseGlossary(job.glossary),
            contextText: kind === 'final' ? job.contextText || '' : '',
            meetingContext: job.meetingContext || '',
            accentRepair: Boolean(job.accentRepair),
          });

          const translated = await this._streamCompletion(
            prompt,
            job.text.length,
            abort.signal,
            (partial) => {
              if (!ttftMs) ttftMs = Date.now() - t0;
              if (!abort.signal.aborted && job.onDelta) {
                job.onDelta({
                  translation: partial,
                  srcLang,
                  targetLang: targetCode,
                  ttftMs,
                });
              }
            }
          );

          if (!abort.signal.aborted && job.onDone) {
            job.onDone({
              translation: translated,
              srcLang,
              targetLang: targetCode,
              ttftMs: ttftMs || Date.now() - t0,
              mtMs: Date.now() - t0,
            });
          }
        } catch (err) {
          if (err?.name !== 'AbortError') {
            console.error(`[MT] ${kind} #${job.id} error:`, err.message);
            if (job.onError) job.onError(err);
          }
        } finally {
          this.activeJob = null;
        }
      }
    } finally {
      this.running = false;
    }
  }

  async _streamCompletion(prompt, sourceLength, signal, onDelta) {
    const maxTokens = Math.min(256, Math.max(48, Math.ceil(sourceLength * 3.5)));
    const res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        messages: [{ role: 'user', content: prompt }],
        stream: true,
        cache_prompt: true,
        temperature: 0.25,
        top_p: 0.6,
        top_k: 20,
        repeat_penalty: 1.05,
        max_tokens: maxTokens,
      }),
    });

    if (!res.ok || !res.body) {
      throw new Error(`llama-server HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let acc = '';
    let lastEmit = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const json = JSON.parse(payload);
          const delta = json.choices?.[0]?.delta?.content;
          if (delta) {
            acc += delta;
            const now = Date.now();
            if (onDelta && now - lastEmit >= 45) {
              lastEmit = now;
              onDelta(cleanTranslation(acc));
            }
          }
        } catch {
          // ignore partial JSON frame
        }
      }
    }

    return cleanTranslation(acc);
  }
}
