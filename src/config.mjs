import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const BIN_DIR = path.join(ROOT_DIR, 'bin');
export const MODELS_DIR = path.join(ROOT_DIR, 'models');
export const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const logicalCores = os.cpus().length || 8;
// Calibrated on i7-12700H (llama-bench): ~60% of logical threads maximizes tg/s (~24 t/s) while keeping ASR responsive,
// and higher batch threads maximize prompt prefill (~129 t/s) for minimal TTFT. Override via MT_THREADS / MT_BATCH_THREADS.
const defaultMtThreads = Math.max(4, Math.min(12, Math.floor(logicalCores * 0.6)));
const defaultMtBatchThreads = Math.max(defaultMtThreads, Math.min(14, Math.max(4, logicalCores - 4)));

export const CONFIG = {
  port: Number(process.env.PORT || 3456),
  host: process.env.HOST || '0.0.0.0',
  llamaPort: Number(process.env.LLAMA_PORT || 3457),
  // When set (e.g. http://llama:3457 in Docker Compose), connect to external llama-server instead of spawning locally
  llamaBaseUrl: (process.env.LLAMA_BASE_URL || '').trim().replace(/\/+$/, ''),
  sampleRate: 16000,
  asrOnlineThreads: Number(process.env.ASR_ONLINE_THREADS || 2),
  asrOfflineThreads: Number(process.env.ASR_OFFLINE_THREADS || 4),
  mtThreads: Number(process.env.MT_THREADS || defaultMtThreads),
  mtBatchThreads: Number(process.env.MT_BATCH_THREADS || defaultMtBatchThreads),
  paths: {
    llamaBinDir: path.join(BIN_DIR, 'llama'),
    llamaServer: path.join(BIN_DIR, 'llama', process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'),
    zipformerDir: path.join(MODELS_DIR, 'zipformer-zh-en'),
    nemotronStreamDir: path.join(MODELS_DIR, 'nemotron-3.5-streaming-560ms'),
    senseVoiceDir: path.join(MODELS_DIR, 'sense-voice'),
    qwen3AsrDir: path.join(MODELS_DIR, 'qwen3-asr-0.6b'),
    parakeetDir: path.join(MODELS_DIR, 'parakeet-tdt-0.6b-v2'),
    vadModel: path.join(MODELS_DIR, 'silero_vad.onnx'),
    mtModel: path.join(MODELS_DIR, 'Hy-MT3-1.8B-Q4_K_M.gguf'),
    testWavsDir: path.join(MODELS_DIR, 'test_wavs'),
  },
};

export const DEFAULT_SETTINGS = {
  // ASR & Translation controls
  asrEngine: 'qwen3', // 'qwen3' | 'parakeet' | 'sensevoice'
  direction: 'en2zh', // 'en2zh' | 'zh2en' | 'auto'
  glossary: '', // newline-separated "source => target" pairs (applied to BOTH ASR hotwords & MT!)
  meetingContext: '', // optional meeting background/accent context for Hy-MT3 error repair
  accentRepair: true, // instruct Hy-MT3 to infer intended meaning from accented/swallowed ASR
  accentStableMode: false, // true: hide tentative draft translation, only display finalized accurate translation
  useContext: true,
  vadThreshold: 0.30, // 0.15 - 0.65 (lower preserves soft/swallowed consonants)
  vadMinSilence: 0.70, // 0.35 - 1.40 seconds
  micNoiseSuppression: false, // false = conference raw anti-swallow mode
  micEchoCancellation: false, // false = independent display screen doesn't emit meeting audio
  paused: false,
  // Display layout & effects
  layout: 'fullscreen', // 'fullscreen' | 'bottom' | 'top' | 'center'
  langView: 'bilingual', // 'bilingual' | 'target-only' | 'split'
  swapOrder: false, // false: target big + source small; true: source top + target bottom
  fontSize: 54, // px for primary translated text
  sourceFontSize: 24, // px for source text
  lineHeight: 1.35,
  maxLines: 6, // visible finalized entries in fullscreen mode (bottom/top uses compact window)
  barHeight: 28, // % height for bottom/top bar modes
  paddingX: 6, // % horizontal margin
  align: 'left', // 'left' | 'center'
  fontFamily: 'system', // 'system' | 'noto' | 'serif' | 'mono'
  fontWeight: 700,
  theme: 'cinema', // 'cinema' | 'dark' | 'light' | 'chroma-green' | 'chroma-blue' | 'custom'
  bgColor: '#07090f',
  bgOpacity: 100, // 0-100
  textColor: '#f8fafc',
  sourceColor: '#94a3b8',
  draftColor: '#93c5fd',
  textShadow: true,
  showStatusDot: true,
  showClock: false,
  autoHideCursor: true,
};
