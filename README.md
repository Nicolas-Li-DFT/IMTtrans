# IMTtrans

<p align="left">
  <b>English</b> | <a href="./README_CN.md">简体中文</a>
</p>

<p align="left">
  <a href="https://github.com/Nicolas-Li-DFT/IMTtrans/actions/workflows/docker.yml"><img src="https://github.com/Nicolas-Li-DFT/IMTtrans/actions/workflows/docker.yml/badge.svg" alt="Docker CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Compute-100%25%20Local%20CPU-10b981" alt="CPU Only" />
  <img src="https://img.shields.io/badge/Languages-EN%20%E2%86%94%20ZH-3b82f6" alt="EN <-> ZH" />
</p>

**100% local, CPU-only real-time English ↔ Chinese meeting subtitle translator** with accent-robust ASR (`Qwen3-ASR 0.6B`), `Hy-MT3-1.8B` streaming translation, independent fullscreen subtitle display, and one-command Docker Compose deployment.

Designed to turn any laptop or mini-PC into a dedicated conference subtitle screen — **zero cloud APIs, zero GPU required, 100% offline once models are downloaded**.

---

## Highlights

- **Dual-Channel Local CPU ASR (`sherpa-onnx-node`)**:
  - **Fast Streaming Preview**: `Streaming Zipformer` bilingual `zh-en` INT8 outputs interim text while speaking (< 150 ms).
  - **Accent-Robust High-Accuracy Finalizer** (hot-switchable live in `/control`):
    - **`Qwen3-ASR 0.6B` (Default)**: Audio-LLM decoder that reconstructs swallowed syllables and heavy accents (Indian English, Singaporean English / Singlish, Mandarin-English code-switching) using full-sentence semantics, with **native `hotwords` injection**.
    - **`NVIDIA Parakeet-TDT 0.6B v2`** *(optional)*: Ultra-fast pure-English engine.
    - **`SenseVoice-Small`**: Ultra-lightweight fallback with automatic direction-locked language ID.
  - **Anti-Swallow Conference Audio & Tunable VAD**: Disables aggressive browser echo-cancellation / noise gating by default so soft consonants and endings are preserved; live-tunable `Silero VAD` threshold & silence window.
- **Local CPU Translation Engine (`llama-server` + Tencent `Hy-MT3-1.8B` Q4_K_M)**:
  - Runs purely on CPU with SSE token streaming and KV Prefix Caching (120–350 ms TTFT after cache warmup).
  - Priority scheduler immediately aborts stale draft translations when a finalized utterance arrives — zero queue buildup and zero CPU contention with ASR.
  - **Unified Meeting Glossary**: Terms entered in `/control` feed BOTH `Qwen3-ASR` hotwords and `Hy-MT3-1.8B` terminology enforcement simultaneously, alongside meeting background context and accent error-repair prompting.
- **Independent Dual-Screen Web UI (`/display` & `/control`)**:
  - **`/display`** (Pure Subtitle Screen): Fullscreen scrolling, bottom/top bar, or centered keynote mode; bilingual stacked, target-only, or side-by-side split; cinema / high-contrast dark / light / green-screen & blue-screen chroma key themes; **Heavy-Accent Stable Mode** (suppresses noisy draft translation flicker); auto-hiding cursor & keyboard shortcuts.
  - **`/control`** (Operator Console & LAN Remote): Mic device selector, VU meter, one-click Singapore meeting preset, live engine hot-switch, pre-meeting text test, real-time style sync to all displays, and one-click `.txt` / `.srt` export.
- **Docker-First, Zero-Model-Bloat Image**:
  - Prebuilt images are published automatically to `ghcr.io/nicolas-li-dft/imttrans:latest` on every push.
  - Models are **not** baked into the image — on first `docker compose up -d`, the `model-init` container automatically downloads offline weights into `./models` using **China mirrors by default (`ModelScope` + `hf-mirror.com`)** with automatic fallback to official Hugging Face / GitHub.

---

## Architecture

```text
Browser Mic (AudioWorklet, 16kHz PCM)
        │  localhost WebSocket
        ▼
┌───────────────────────────────────────────┐
│  imttrans-app (Node.js + sherpa-onnx CPU) │
│   • Fast draft: Streaming Zipformer INT8  │
│   • Accurate final: Silero VAD +          │
│     Qwen3-ASR 0.6B (Audio-LLM + Hotwords) │
│   • Web UI: /display & /control           │
└───────────────────┬───────────────────────┘
                    │ HTTP SSE (internal Docker network)
                    ▼
┌───────────────────────────────────────────┐
│  imttrans-llama (static llama-server CPU) │
│   • Tencent Hy-MT3-1.8B (Q4_K_M GGUF)     │
│   • KV Prefix Cache + Glossary + Context  │
└───────────────────────────────────────────┘
        ▲                       ▲
        └──── ./models volume ──┘  (auto-fetched once by model-init)
```

---

## Quick Start

### Option 1: Docker Compose with Prebuilt Image (Recommended, Zero Build)

No need to install Node.js or compile anything locally:

```bash
git clone https://github.com/Nicolas-Li-DFT/IMTtrans.git
cd IMTtrans
docker compose up -d
```

> **First startup note:** The `model-init` container automatically downloads ~2.6 GB of offline models into `./models` (defaulting to China mirrors: `ModelScope` + `hf-mirror.com`). Follow download progress with:
> ```bash
> docker compose logs -f model-init
> ```
> Once complete, `imttrans-llama` and `imttrans-app` start automatically. Subsequent restarts skip download in < 1 second.

Outside mainland China? Switch to official upstream endpoints via `.env` (copy from `.env.example`):

```bash
MODEL_MIRROR=global docker compose up -d
```

Open in your browser:
- **Control Panel**: `http://localhost:3456/control`
- **Subtitle Screen**: `http://localhost:3456/display` (move to your projector/second monitor and press `F` for fullscreen)

> **Dual-Screen & LAN Remote Tip:** Keep microphone capture on the host PC (`http://localhost:3456`). Any phone or tablet on the same Wi-Fi can open `http://<host-lan-ip>:3456/control` to adjust fonts, glossary, and layout without touching the projector screen.

### Option 2: Build Docker Image Locally from Source

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

### Option 3: Native Node.js (Windows / Linux / macOS)

Requires Node.js >= 20:

```bash
npm install
npm run setup     # Defaults to MODEL_MIRROR=cn; set MODEL_MIRROR=global if outside CN
npm start         # Or double-click start.bat on Windows
```

Optional extra ASR models:

```bash
npm run setup -- --parakeet   # Add NVIDIA Parakeet-TDT 0.6B v2 (fast pure-English)
npm run setup -- --nemotron   # Add NVIDIA Nemotron 3.5 0.6B multilingual streaming
npm run setup -- --all        # Download all optional models
```

Run the end-to-end self-check (ASR + Hy-MT3 + WebSocket pipeline):

```bash
npm test
```

---

## Display (`/display`) Keyboard Shortcuts

| Key | Action |
| :--- | :--- |
| `F` | Toggle fullscreen |
| `Space` | Start / stop local microphone capture |
| `S` | Open / close quick settings drawer |
| `P` | Pause / resume translation |
| `C` | Clear screen |
| `+` / `-` | Increase / decrease subtitle font size |

---

## Configuration (`.env`)

Copy [`.env.example`](./.env.example) to `.env` to customize:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `IMTTRANS_IMAGE` | `ghcr.io/nicolas-li-dft/imttrans:latest` | Prebuilt Docker image |
| `MODEL_MIRROR` | `cn` | `cn` (`ModelScope` + `hf-mirror.com`) or `global` (official HF/GitHub) |
| `HF_ENDPOINT` | *(empty)* | Custom Hugging Face mirror base URL |
| `PORT` | `3456` | Exposed web & WebSocket port |
| `MT_THREADS` | `12` | `llama-server` token-generation CPU threads |
| `MT_BATCH_THREADS` | `14` | `llama-server` prompt-prefill CPU threads |
| `ASR_ONLINE_THREADS` | `2` | Streaming ASR CPU threads |
| `ASR_OFFLINE_THREADS` | `4` | Offline high-accuracy ASR (`Qwen3-ASR`) CPU threads |

---

## License & Third-Party Models

- **IMTtrans source code**: Released under the [MIT License](./LICENSE).
- **Downloaded models & runtimes** (fetched at runtime, not redistributed in this repository) remain subject to their respective upstream licenses:
  - [Tencent Hy-MT3-1.8B](https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF) (Apache-2.0)
  - [Qwen3-ASR-0.6B](https://huggingface.co/csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25) & [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache-2.0)
  - [llama.cpp](https://github.com/ggml-org/llama.cpp) (MIT)
  - [Silero VAD](https://github.com/snakers4/silero-vad) (MIT)
