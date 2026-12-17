import { createWriteStream } from 'node:fs';
import { mkdir, rename, stat, rm, readdir } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CONFIG } from '../src/config.mjs';

const execFileAsync = promisify(execFile);

const MIRROR_MODE = (process.env.MODEL_MIRROR || 'cn').trim().toLowerCase();
const CUSTOM_HF = (process.env.HF_ENDPOINT || '').trim().replace(/\/+$/, '');

// Build ordered candidate mirror endpoints (China mirrors by default, automatic fallback to global)
function hfEndpoints() {
  const list = [];
  if (CUSTOM_HF) list.push(CUSTOM_HF);
  if (MIRROR_MODE !== 'global') {
    list.push('https://hf-mirror.com', 'https://huggingface.co');
  } else {
    list.push('https://huggingface.co', 'https://hf-mirror.com');
  }
  return [...new Set(list)];
}

function hfUrls(repo, filePath) {
  return hfEndpoints().map((base) => `${base}/${repo}/resolve/main/${filePath}`);
}

function hyMtUrls() {
  const ms = 'https://modelscope.cn/models/Tencent-Hunyuan/Hy-MT3-1.8B-GGUF/resolve/master/Hy-MT3-1.8B-Q4_K_M.gguf';
  const hf = hfUrls('tencent/Hy-MT3-1.8B-GGUF', 'Hy-MT3-1.8B-Q4_K_M.gguf');
  return MIRROR_MODE !== 'global' ? [ms, ...hf] : [...hf, ms];
}

function vadUrls() {
  const gh = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx';
  const hf = hfUrls('freddyaboulton/silero-vad', 'silero_vad.onnx');
  return MIRROR_MODE !== 'global' ? [...hf, gh] : [gh, ...hf];
}

const FALLBACK_LLAMA_ZIP = 'https://github.com/ggml-org/llama.cpp/releases/download/b12809/llama-b12809-bin-win-cpu-x64.zip';

async function fileReady(filePath, minBytes = 64) {
  try {
    const s = await stat(filePath);
    return s.isFile() && s.size >= minBytes;
  } catch {
    return false;
  }
}

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRangeChunk(url, start, end, label) {
  const expected = end - start + 1;
  for (let attempt = 1; attempt <= 8; attempt++) {
    const ac = new AbortController();
    try {
      const res = await withTimeout(
        fetch(url, {
          redirect: 'follow',
          headers: { 'User-Agent': 'IMTtrans/1.0', Range: `bytes=${start}-${end}` },
          signal: ac.signal,
        }),
        15_000,
        'connect timeout 15s'
      );
      if (res.status !== 206 || !res.body) {
        throw new Error(`HTTP ${res.status}`);
      }
      const chunks = [];
      let got = 0;
      const reader = res.body.getReader();
      try {
        while (true) {
          const { value, done } = await withTimeout(reader.read(), 15_000, 'read timeout 15s');
          if (done) break;
          chunks.push(value);
          got += value.byteLength;
        }
      } finally {
        reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      if (got !== expected) {
        throw new Error(`short chunk (${got}/${expected})`);
      }
      return Buffer.concat(chunks, got);
    } catch (err) {
      ac.abort();
      if (attempt === 8) {
        throw new Error(`${label} chunk ${start}-${end} failed: ${err.message}`);
      }
      const waitMs = Math.min(8000, attempt * 1000);
      console.warn(`  [chunk-retry ${attempt}] ${label} @ ${(start / 1048576).toFixed(1)}MB: ${err.message}`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

async function downloadFromSingleUrl(url, destPath, label) {
  await mkdir(path.dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part`;

  let existing = 0;
  try {
    const ps = await stat(partPath);
    if (ps.isFile()) existing = ps.size;
  } catch {
    existing = 0;
  }

  let total = 0;
  let supportsRange = false;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const head = await withTimeout(
        fetch(url, {
          method: 'HEAD',
          redirect: 'follow',
          headers: { 'User-Agent': 'IMTtrans/1.0' },
        }),
        10_000,
        'HEAD timeout'
      );
      if (head.ok) {
        total = Number(head.headers.get('content-length') || 0);
        supportsRange = (head.headers.get('accept-ranges') || '').toLowerCase().includes('bytes');
        break;
      }
      if (head.status === 404 || head.status === 403 || head.status === 401) {
        throw new Error(`HTTP ${head.status}`);
      }
    } catch (err) {
      if (/HTTP (401|403|404)/.test(err.message)) throw err;
      await new Promise((r) => setTimeout(r, attempt * 1000));
    }
  }

  if (total > 0 && existing === total) {
    await rename(partPath, destPath);
    console.log(`[done] ${label} (${(total / 1048576).toFixed(1)} MB)`);
    return;
  }
  if (total > 0 && existing > total) {
    existing = 0;
    await rm(partPath, { force: true });
  }

  // Ordered sequential 8MB Range chunks for large files: avoids both concurrent rate-limits and long-stream CDN throttling
  if (supportsRange && total >= 16 * 1048576) {
    const CHUNK = 8 * 1048576;
    const ranges = [];
    for (let pos = existing; pos < total; pos += CHUNK) {
      ranges.push([pos, Math.min(total - 1, pos + CHUNK - 1)]);
    }
    console.log(
      `[${existing > 0 ? 'resume' : 'download'}] ${label} (${(existing / 1048576).toFixed(1)} -> ${(total / 1048576).toFixed(1)} MB, ${ranges.length} chunks) ...`
    );

    const ws = createWriteStream(partPath, { flags: existing > 0 ? 'a' : 'w' });
    let writtenBytes = existing;
    try {
      for (const [start, end] of ranges) {
        const buf = await fetchRangeChunk(url, start, end, label);
        await new Promise((resolve, reject) => {
          ws.write(buf, (e) => (e ? reject(e) : resolve()));
        });
        writtenBytes += buf.byteLength;
        const pct = ((writtenBytes / total) * 100).toFixed(1);
        console.log(
          `  ${label}: ${(writtenBytes / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB (${pct}%)`
        );
      }
      await new Promise((resolve, reject) => {
        ws.end((e) => (e ? reject(e) : resolve()));
      });
    } catch (err) {
      ws.destroy();
      throw err;
    }

    const finalStat = await stat(partPath);
    if (finalStat.size !== total) {
      throw new Error(`Size mismatch after chunked download (${finalStat.size}/${total})`);
    }
    await rename(partPath, destPath);
    console.log(`[done] ${label} (${(finalStat.size / 1048576).toFixed(1)} MB)`);
    return;
  }

  // Single-stream resumable download (used for small files & mirrors like ModelScope without HEAD content-length)
  const maxConsecutiveFails = 8;
  let consecutiveFails = 0;

  while (consecutiveFails < maxConsecutiveFails) {
    existing = 0;
    try {
      const ps = await stat(partPath);
      if (ps.isFile()) existing = ps.size;
    } catch {
      existing = 0;
    }

    const headers = { 'User-Agent': 'IMTtrans/1.0' };
    if (existing > 0) {
      headers.Range = `bytes=${existing}-`;
      console.log(
        `[resume] ${label} from ${(existing / 1048576).toFixed(1)} MB (retry ${consecutiveFails}/${maxConsecutiveFails}) ...`
      );
    } else {
      console.log(`[download] ${label} ...`);
    }

    const ac = new AbortController();
    let stallTimer = null;
    const armStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => ac.abort(new Error('stream stalled for 25s')), 25_000);
    };

    try {
      armStall();
      const res = await fetch(url, { redirect: 'follow', headers, signal: ac.signal });
      if (res.status === 416 && existing > 0) {
        clearTimeout(stallTimer);
        await rename(partPath, destPath);
        const s = await stat(destPath);
        console.log(`[done] ${label} (${(s.size / 1048576).toFixed(1)} MB)`);
        return;
      }
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }

      const isPartial = res.status === 206 && existing > 0;
      const startBytes = isPartial ? existing : 0;
      const contentLen = Number(res.headers.get('content-length') || 0);
      const streamTotal = contentLen > 0 ? startBytes + contentLen : 0;
      let downloaded = startBytes;
      let lastLog = Date.now();

      const nodeStream = Readable.fromWeb(res.body);
      nodeStream.on('data', (chunk) => {
        armStall();
        downloaded += chunk.length;
        if (downloaded - startBytes > 1048576) {
          consecutiveFails = 0;
        }
        const now = Date.now();
        if (now - lastLog > 2000) {
          lastLog = now;
          const mb = (downloaded / 1048576).toFixed(1);
          if (streamTotal > 0) {
            const pct = ((downloaded / streamTotal) * 100).toFixed(1);
            const totalMb = (streamTotal / 1048576).toFixed(1);
            console.log(`  ${label}: ${mb} / ${totalMb} MB (${pct}%)`);
          } else {
            console.log(`  ${label}: ${mb} MB`);
          }
        }
      });

      const ws = createWriteStream(partPath, { flags: isPartial ? 'a' : 'w' });
      await pipeline(nodeStream, ws);
      clearTimeout(stallTimer);

      const finalStat = await stat(partPath);
      if (streamTotal > 0 && finalStat.size < streamTotal) {
        throw new Error(`Incomplete download (${finalStat.size}/${streamTotal} bytes)`);
      }

      await rename(partPath, destPath);
      console.log(`[done] ${label} (${(finalStat.size / 1048576).toFixed(1)} MB)`);
      return;
    } catch (err) {
      clearTimeout(stallTimer);
      if (/HTTP (401|403|404)/.test(err.message)) throw err;
      consecutiveFails++;
      if (consecutiveFails >= maxConsecutiveFails) {
        throw new Error(`${label} failed after ${maxConsecutiveFails} errors: ${err.message}`);
      }
      const waitSec = Math.min(12, consecutiveFails * 2);
      console.warn(`  [retry] ${label}: ${err.message} — retrying in ${waitSec}s...`);
      await new Promise((r) => setTimeout(r, waitSec * 1000));
    }
  }
}

async function downloadFile(urlOrUrls, destPath, label) {
  if (await fileReady(destPath)) {
    console.log(`[skip] ${label} (already exists)`);
    return;
  }
  const urls = Array.isArray(urlOrUrls) ? urlOrUrls : [urlOrUrls];
  let lastErr;
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    const host = new URL(url).host;
    if (i > 0) {
      console.log(`[fallback] Trying mirror ${host} for ${label} ...`);
    }
    try {
      await downloadFromSingleUrl(url, destPath, `${label} [${host}]`);
      return;
    } catch (err) {
      lastErr = err;
      console.warn(`[warn] ${host} failed for ${label}: ${err.message}`);
      // Clear mismatched .part only when switching to a different mirror host
      if (i + 1 < urls.length) {
        await rm(`${destPath}.part`, { force: true }).catch(() => {});
      }
    }
  }
  throw lastErr || new Error(`Failed to download ${label}`);
}

async function resolveLlamaWinCpuUrl() {
  try {
    const res = await fetch('https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10', {
      headers: { 'User-Agent': 'IMTtrans/1.0' },
    });
    if (!res.ok) return FALLBACK_LLAMA_ZIP;
    const releases = await res.json();
    for (const rel of releases) {
      const asset = (rel.assets || []).find((a) => /bin-win-cpu-x64\.zip$/i.test(a.name));
      if (asset?.browser_download_url) {
        console.log(`[llama.cpp] Resolved release ${rel.tag_name}: ${asset.name}`);
        return asset.browser_download_url;
      }
    }
  } catch (err) {
    console.warn(`[llama.cpp] Release lookup failed (${err.message}), using fallback`);
  }
  return FALLBACK_LLAMA_ZIP;
}

async function setupLlamaServer() {
  if (process.platform !== 'win32') {
    console.log('[skip] llama-server binary (provided by Docker llama service on Linux/macOS)');
    return;
  }
  if (await fileReady(CONFIG.paths.llamaServer, 4096)) {
    console.log('[skip] llama-server.exe (already exists)');
    return;
  }
  const url = await resolveLlamaWinCpuUrl();
  const zipPath = path.join(CONFIG.paths.llamaBinDir, 'llama-win-cpu-x64.zip');
  await downloadFile(url, zipPath, 'llama.cpp Windows CPU binary');

  console.log('[extract] Extracting llama-server.exe ...');
  await execFileAsync('powershell', [
    '-NoProfile',
    '-Command',
    `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${CONFIG.paths.llamaBinDir.replace(/'/g, "''")}' -Force`,
  ]);

  if (!(await fileReady(CONFIG.paths.llamaServer, 4096))) {
    const entries = await readdir(CONFIG.paths.llamaBinDir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory()) {
        const candidate = path.join(CONFIG.paths.llamaBinDir, e.name, 'llama-server.exe');
        if (await fileReady(candidate, 4096)) {
          const subFiles = await readdir(path.join(CONFIG.paths.llamaBinDir, e.name));
          for (const f of subFiles) {
            await rename(
              path.join(CONFIG.paths.llamaBinDir, e.name, f),
              path.join(CONFIG.paths.llamaBinDir, f)
            );
          }
          break;
        }
      }
    }
  }

  await rm(zipPath, { force: true });
  if (!(await fileReady(CONFIG.paths.llamaServer, 4096))) {
    throw new Error(`llama-server.exe not found after extraction in ${CONFIG.paths.llamaBinDir}`);
  }
  console.log('[done] llama-server.exe ready');
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const includeAll = args.has('--all');
  const includeParakeet = includeAll || args.has('--parakeet');
  const includeNemotron = includeAll || args.has('--nemotron');

  console.log(
    `=== IMTtrans Model Setup (mirror=${MIRROR_MODE}${CUSTOM_HF ? `, HF_ENDPOINT=${CUSTOM_HF}` : ''}) ===`
  );

  const REPO_ZIPFORMER = 'csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20';
  // Official Alibaba FunAudioLLM 2024-07-17 multilingual model (avoid 2025-09-09 Cantonese-only fine-tune)
  const REPO_SENSEVOICE = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17';
  const REPO_QWEN3 = 'csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25';
  const REPO_PARAKEET = 'csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8';
  const REPO_NEMOTRON = 'csukuangfj2/sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11';

  const tasks = [
    () => setupLlamaServer(),
    () => downloadFile(vadUrls(), CONFIG.paths.vadModel, 'Silero VAD (silero_vad.onnx)'),

    // 1. Qwen3-ASR 0.6B (Audio-LLM, multi-accent Indian/Singaporean + code-switching + hotwords)
    () => downloadFile(hfUrls(REPO_QWEN3, 'conv_frontend.onnx'), path.join(CONFIG.paths.qwen3AsrDir, 'conv_frontend.onnx'), 'Qwen3-ASR conv_frontend'),
    () => downloadFile(hfUrls(REPO_QWEN3, 'tokenizer/vocab.json'), path.join(CONFIG.paths.qwen3AsrDir, 'tokenizer', 'vocab.json'), 'Qwen3-ASR vocab.json'),
    () => downloadFile(hfUrls(REPO_QWEN3, 'tokenizer/merges.txt'), path.join(CONFIG.paths.qwen3AsrDir, 'tokenizer', 'merges.txt'), 'Qwen3-ASR merges.txt'),
    () => downloadFile(hfUrls(REPO_QWEN3, 'tokenizer/tokenizer_config.json'), path.join(CONFIG.paths.qwen3AsrDir, 'tokenizer', 'tokenizer_config.json'), 'Qwen3-ASR tokenizer_config.json'),
    () => downloadFile(hfUrls(REPO_QWEN3, 'test_wavs/codeswitch.wav'), path.join(CONFIG.paths.testWavsDir, 'codeswitch.wav'), 'Test audio (codeswitch.wav)'),
    () => downloadFile(hfUrls(REPO_QWEN3, 'encoder.int8.onnx'), path.join(CONFIG.paths.qwen3AsrDir, 'encoder.int8.onnx'), 'Qwen3-ASR encoder (int8)'),
    () => downloadFile(hfUrls(REPO_QWEN3, 'decoder.int8.onnx'), path.join(CONFIG.paths.qwen3AsrDir, 'decoder.int8.onnx'), 'Qwen3-ASR decoder (int8)'),

    // 2. Streaming Zipformer & SenseVoice fallback
    () => downloadFile(hfUrls(REPO_ZIPFORMER, 'encoder-epoch-99-avg-1.int8.onnx'), path.join(CONFIG.paths.zipformerDir, 'encoder-epoch-99-avg-1.int8.onnx'), 'Zipformer zh-en encoder (int8)'),
    () => downloadFile(hfUrls(REPO_ZIPFORMER, 'decoder-epoch-99-avg-1.onnx'), path.join(CONFIG.paths.zipformerDir, 'decoder-epoch-99-avg-1.onnx'), 'Zipformer zh-en decoder'),
    () => downloadFile(hfUrls(REPO_ZIPFORMER, 'joiner-epoch-99-avg-1.int8.onnx'), path.join(CONFIG.paths.zipformerDir, 'joiner-epoch-99-avg-1.int8.onnx'), 'Zipformer zh-en joiner (int8)'),
    () => downloadFile(hfUrls(REPO_ZIPFORMER, 'tokens.txt'), path.join(CONFIG.paths.zipformerDir, 'tokens.txt'), 'Zipformer tokens.txt'),
    () => downloadFile(hfUrls(REPO_SENSEVOICE, 'model.int8.onnx'), path.join(CONFIG.paths.senseVoiceDir, 'model.int8.onnx'), 'SenseVoice-Small multilingual (int8)'),
    () => downloadFile(hfUrls(REPO_SENSEVOICE, 'tokens.txt'), path.join(CONFIG.paths.senseVoiceDir, 'tokens.txt'), 'SenseVoice tokens.txt'),
    () => downloadFile(hfUrls(REPO_SENSEVOICE, 'test_wavs/en.wav'), path.join(CONFIG.paths.testWavsDir, 'en.wav'), 'Test audio (en.wav)'),
    () => downloadFile(hfUrls(REPO_SENSEVOICE, 'test_wavs/zh.wav'), path.join(CONFIG.paths.testWavsDir, 'zh.wav'), 'Test audio (zh.wav)'),

    // 3. Tencent Hy-MT3-1.8B GGUF (ModelScope primary in CN mode -> hf-mirror -> HF)
    () => downloadFile(hyMtUrls(), CONFIG.paths.mtModel, 'Tencent Hy-MT3-1.8B (Q4_K_M GGUF)'),
  ];

  if (includeParakeet) {
    tasks.push(
      () => downloadFile(hfUrls(REPO_PARAKEET, 'tokens.txt'), path.join(CONFIG.paths.parakeetDir, 'tokens.txt'), 'Parakeet-TDT tokens.txt'),
      () => downloadFile(hfUrls(REPO_PARAKEET, 'joiner.int8.onnx'), path.join(CONFIG.paths.parakeetDir, 'joiner.int8.onnx'), 'Parakeet-TDT joiner (int8)'),
      () => downloadFile(hfUrls(REPO_PARAKEET, 'decoder.int8.onnx'), path.join(CONFIG.paths.parakeetDir, 'decoder.int8.onnx'), 'Parakeet-TDT decoder (int8)'),
      () => downloadFile(hfUrls(REPO_PARAKEET, 'encoder.int8.onnx'), path.join(CONFIG.paths.parakeetDir, 'encoder.int8.onnx'), 'Parakeet-TDT encoder (int8)')
    );
  }

  if (includeNemotron) {
    tasks.push(
      () => downloadFile(hfUrls(REPO_NEMOTRON, 'tokens.txt'), path.join(CONFIG.paths.nemotronStreamDir, 'tokens.txt'), 'Nemotron-3.5 Streaming tokens.txt'),
      () => downloadFile(hfUrls(REPO_NEMOTRON, 'joiner.int8.onnx'), path.join(CONFIG.paths.nemotronStreamDir, 'joiner.int8.onnx'), 'Nemotron-3.5 Streaming joiner (int8)'),
      () => downloadFile(hfUrls(REPO_NEMOTRON, 'decoder.int8.onnx'), path.join(CONFIG.paths.nemotronStreamDir, 'decoder.int8.onnx'), 'Nemotron-3.5 Streaming decoder (int8)'),
      () => downloadFile(hfUrls(REPO_NEMOTRON, 'encoder.int8.onnx'), path.join(CONFIG.paths.nemotronStreamDir, 'encoder.int8.onnx'), 'Nemotron-3.5 Streaming encoder (int8)')
    );
  }

  for (const fn of tasks) {
    await fn();
  }

  console.log('\n=== Setup complete! Models are ready in ./models ===');
}

main().catch((err) => {
  console.error('\n[setup error]', err.message);
  process.exit(1);
});
