import assert from 'node:assert/strict';
import path from 'node:path';
import sherpa_onnx from 'sherpa-onnx-node';
import WebSocket from 'ws';
import { CONFIG } from '../src/config.mjs';
import { DualAsrEngine } from '../src/asr.mjs';
import {
  LocalTranslator,
  detectSourceLang,
  parseGlossary,
  extractGlossaryHotwords,
  buildHyMtPrompt,
} from '../src/translator.mjs';
import { createAppServer } from '../src/server.mjs';

async function main() {
  console.log('=== 1. Pure Logic Self-Checks ===');
  assert.equal(detectSourceLang('Hello everyone, welcome to the meeting'), 'en');
  assert.equal(detectSourceLang('大家好，欢迎参加今天的会议'), 'zh');
  assert.equal(detectSourceLang('anything', 'en'), 'en');
  const gl = parseGlossary('IMTtrans => 即时译\n# comment\nQ4 OKR = 第四季度目标\nPayNow');
  assert.deepEqual(gl, [
    ['IMTtrans', '即时译'],
    ['Q4 OKR', '第四季度目标'],
    ['PayNow', 'PayNow'],
  ]);
  assert.equal(extractGlossaryHotwords('IMTtrans => 即时译\nPayNow'), 'IMTtrans, PayNow');
  const p = buildHyMtPrompt({
    text: 'Hello',
    targetName: '中文',
    glossaryPairs: gl,
    meetingContext: '新加坡会议',
    accentRepair: true,
  });
  assert.ok(p.includes('IMTtrans 翻译成 即时译'));
  assert.ok(p.includes('【背景信息】'));
  assert.ok(p.includes('新加坡会议'));
  console.log('  [PASS] language detection, glossary/hotwords parsing, accent-repair prompt builder');

  console.log('\n=== 2. Multi-Engine ASR Real CPU Comparison (X-ASR + Qwen3-ASR + Parakeet + SenseVoice) ===');
  const asr = new DualAsrEngine();
  await asr.init('qwen3');
  const available = asr.getAvailableEngines();
  console.log(`  Streaming draft model: ${asr.onlineModelName}`);
  console.log(`  Available final engines: ${available.join(', ')}`);

  const enWav = sherpa_onnx.readWave(path.join(CONFIG.paths.testWavsDir, 'en.wav'));
  const zhWav = sherpa_onnx.readWave(path.join(CONFIG.paths.testWavsDir, 'zh.wav'));

  for (const engine of available) {
    const rEn = await asr.transcribeOffline(enWav.samples, enWav.sampleRate, engine);
    console.log(`  [${engine}] EN (${rEn.asrMs}ms, lang=${rEn.lang}): "${rEn.text}"`);
    assert.ok(/[A-Za-z]{3,}/.test(rEn.text), `Expected English text from ${engine}`);

    if (engine !== 'parakeet') {
      const rZh = await asr.transcribeOffline(zhWav.samples, zhWav.sampleRate, engine);
      console.log(`  [${engine}] ZH (${rZh.asrMs}ms, lang=${rZh.lang}): "${rZh.text}"`);
      assert.ok(/[\u4e00-\u9fff]{2,}/.test(rZh.text), `Expected Chinese text from ${engine}`);
    }
  }

  // Test streaming dual-channel on en.wav with Qwen3-ASR
  await asr.setEngine(available.includes('qwen3') ? 'qwen3' : available[0]);
  const drafts = [];
  const finals = [];
  asr.on('draft', (d) => drafts.push(d));
  asr.on('final', (f) => finals.push(f));

  const chunkSize = 1600;
  for (let i = 0; i < enWav.samples.length; i += chunkSize) {
    asr.pushAudio(enWav.samples.subarray(i, Math.min(i + chunkSize, enWav.samples.length)));
  }
  asr.pushAudio(new Float32Array(Math.round(CONFIG.sampleRate * 0.9)));
  asr.flush();
  await asr.decodeChain;

  console.log(`  Streaming drafts emitted: ${drafts.length} (last: "${drafts.at(-1)?.text || ''}")`);
  console.log(`  Finalized segments: ${finals.length} (engine=${finals.at(-1)?.engine}, text="${finals.at(-1)?.text || ''}", asrMs=${finals.at(-1)?.asrMs}ms)`);
  assert.ok(drafts.length > 0, 'Expected live streaming drafts');
  assert.ok(finals.length > 0, 'Expected finalized segment');
  console.log('  [PASS] Multi-engine & dual-channel ASR');

  console.log('\n=== 3. Hy-MT3-1.8B Singapore Accent Repair & Glossary Check ===');
  const mt = new LocalTranslator();
  await mt.start();
  try {
    const sgContext =
      '新加坡商业/技术会议，发言人多为印度口音及新加坡华裔英语口音（可能含 Singlish 语气词、连读吞音或中英混说），请结合商务上下文准确意译。';

    const r1 = await mt.translateOnce({
      text: 'Okay lah, actually we need to deploy the pay now integration before cue four, can or not?',
      direction: 'en2zh',
      glossary: 'PayNow => PayNow\nMAS => 新加坡金管局',
      meetingContext: sgContext,
      accentRepair: true,
    });
    console.log(`  SG Accent Repair EN->ZH (TTFT=${r1.ttftMs}ms, total=${r1.totalMs}ms): "${r1.text}"`);
    assert.ok(/[\u4e00-\u9fff]{4,}/.test(r1.text), 'Expected Chinese translation');
    assert.ok(r1.text.includes('PayNow'), `Expected PayNow preserved in: ${r1.text}`);

    const r2 = await mt.translateOnce({
      text: '非常感谢各位今天的到来，我们这套本地会议字幕系统完全在 CPU 上离线运行。',
      direction: 'zh2en',
      meetingContext: sgContext,
      accentRepair: true,
    });
    console.log(`  ZH->EN (TTFT=${r2.ttftMs}ms, total=${r2.totalMs}ms): "${r2.text}"`);
    assert.ok(/[A-Za-z]{6,}/.test(r2.text), 'Expected English translation');
    console.log('  [PASS] Hy-MT3-1.8B accent repair & glossary');
  } finally {
    mt.stop();
  }

  console.log('\n=== 4. Full End-to-End WebSocket Pipeline Check ===');
  CONFIG.port = 3499;
  CONFIG.llamaPort = 3498;
  const app = await createAppServer();
  await app.start();
  try {
    const res = await fetch(`http://127.0.0.1:${CONFIG.port}/api/health`);
    const health = await res.json();
    assert.equal(health.ok, true);

    const ws = new WebSocket(`ws://127.0.0.1:${CONFIG.port}/ws`);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    const receivedFinal = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for WS final translation')), 20000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'segment' && msg.segment.status === 'final' && msg.segment.translation) {
          clearTimeout(timer);
          resolve(msg.segment);
        }
      });
    });

    ws.send(JSON.stringify({ type: 'claim_audio' }));
    const int16 = new Int16Array(enWav.samples.length);
    for (let i = 0; i < enWav.samples.length; i++) {
      int16[i] = Math.max(-32768, Math.min(32767, Math.round(enWav.samples[i] * 32767)));
    }
    for (let i = 0; i < int16.length; i += 1600) {
      const slice = int16.subarray(i, Math.min(i + 1600, int16.length));
      ws.send(Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength));
    }
    ws.send(Buffer.alloc(Math.round(CONFIG.sampleRate * 0.9) * 2));
    ws.send(JSON.stringify({ type: 'stop_audio' }));

    const finalSeg = await receivedFinal;
    console.log(
      `  WS Final Segment [${finalSeg.asrEngine}]: "${finalSeg.source}" => "${finalSeg.translation}" (asr=${finalSeg.asrMs}ms, mt=${finalSeg.mtMs}ms)`
    );
    assert.ok(/[\u4e00-\u9fff]{2,}/.test(finalSeg.translation), 'Expected Chinese translation over WebSocket');
    ws.close();
    console.log('  [PASS] Full WebSocket audio -> ASR -> Hy-MT3 -> subtitle pipeline');
  } finally {
    app.stop();
  }

  console.log('\n=== ALL SMOKE TESTS PASSED ===');
}

main().catch((err) => {
  console.error('\n[SMOKE TEST FAILED]', err);
  process.exit(1);
});
