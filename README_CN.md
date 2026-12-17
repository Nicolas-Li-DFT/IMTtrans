# IMTtrans

<p align="left">
  <a href="./README.md">English</a> | <b>简体中文</b>
</p>

<p align="left">
  <a href="https://github.com/Nicolas-Li-DFT/IMTtrans/actions/workflows/docker.yml"><img src="https://github.com/Nicolas-Li-DFT/IMTtrans/actions/workflows/docker.yml/badge.svg" alt="Docker CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Compute-100%25%20%E6%9C%AC%E6%9C%BA%E7%BA%AF%20CPU-10b981" alt="纯 CPU" />
  <img src="https://img.shields.io/badge/%E8%AF%AD%E8%A8%80-%E4%B8%AD%E8%8B%B1%E5%8F%8C%E5%90%91-3b82f6" alt="中英双向" />
</p>

**100% 本机纯 CPU 离线运行的中英实时会议字幕翻译软件**，内置抗重口音语音识别（`Qwen3-ASR 0.6B`）与 `Hy-MT3-1.8B` 流式翻译，面向会议室独立大屏 / 投影 / 副屏展示设计，支持 Docker Compose 一键部署。

**无需远程 API、无需独立显卡**，首次自动拉取模型后即可完全断网离线使用。

---

## 核心特性

- **双通道本地 CPU 语音识别（`sherpa-onnx-node`）**：
  - **快通道（边说边出）**：`Streaming Zipformer` 中英双语 INT8 流式识别（< 150 ms 出实时草稿）。
  - **高精度定稿通道（控制台支持现场热切换）**：
    - **`Qwen3-ASR 0.6B`（默认推荐）**：带大语言模型解码器的 Audio-LLM，专门应对**印度英语、新加坡华裔英语（Singlish）、快语速吞音与中英混说**，靠整句语义补全被吞掉的音节，并**原生支持 `hotwords` 热词偏置**。
    - **`NVIDIA Parakeet-TDT 0.6B v2`** *(可选)*：极速纯英高精度引擎。
    - **`SenseVoice-Small`**：超轻量极速备选，按翻译方向自动锁定语种。
  - **会议室防吞音收音与 VAD 实时微调**：默认关闭浏览器激进回声消除与强降噪（保留弱读尾音与轻辅音），支持在控制台直接拖动滑块调节 `Silero VAD` 灵敏度与断句停顿时长。
- **本地 CPU 翻译引擎（`llama-server` + 腾讯 `Hy-MT3-1.8B` Q4_K_M）**：
  - 纯 CPU 多核流式输出（SSE），开启 KV Prefix Cache（预热后首字延迟约 120–350 ms）。
  - 优先级调度：停顿定稿瞬间立刻中断过时的草稿翻译，避免与 `Qwen3-ASR` 争抢 CPU 核心，绝不排队积压。
  - **术语表上下游贯通**：录入的会议专有名词（人名、公司名、缩写）会**同时注入 `Qwen3-ASR` 热词与 `Hy-MT3-1.8B` 翻译术语表**，配合会议背景提示词自动修补口音误听。
- **独立双屏 Web 界面（`/display` + `/control`）**：
  - **`/display`（纯净独立大屏）**：全屏滚动、底部/顶部字幕条、居中聚焦模式；双语上下对照、纯译文大屏、左右双栏；影院深空 / 纯黑高对比 / 明亮白底 / 绿幕与蓝幕抠像配色；**重口音稳健模式**（说话中不闪烁错译草稿，定稿后稳出准译文）；鼠标静止自动隐藏 + 全套快捷键。
  - **`/control`（操作员控制台 / 局域网遥控）**：麦克风选择与音量表、**一键新加坡会议预设**、ASR 引擎热切换、会前文本直推测试、大屏样式实时同步、`.txt` / `.srt` 字幕一键导出。
- **开箱即用的轻量 Docker 镜像（不含臃肿模型）**：
  - 每次代码推送由 GitHub Actions 自动构建并发布至 `ghcr.io/nicolas-li-dft/imttrans:latest`，**不想本地编译可直接拉镜像运行**。
  - 镜像内不打包几 GB 模型文件；用户执行 `docker compose up -d` 启动时，由 `model-init` 初始化容器**默认走国内镜像（ModelScope 魔搭 + `hf-mirror.com`）自动下载到宿主机 `./models`**（失败自动回退官方源），后续启动秒级跳过。

---

## 架构总览

```text
浏览器麦克风 (AudioWorklet, 16kHz PCM)
        │  本机 WebSocket
        ▼
┌───────────────────────────────────────────┐
│  imttrans-app (Node.js + sherpa-onnx CPU) │
│   • 流式快通道: Zipformer 中英 INT8        │
│   • 高精度定稿: Silero VAD +              │
│     Qwen3-ASR 0.6B (Audio-LLM + 热词)     │
│   • 双屏界面: /display & /control          │
└───────────────────┬───────────────────────┘
                    │ HTTP SSE (Docker 内网)
                    ▼
┌───────────────────────────────────────────┐
│  imttrans-llama (静态编译 llama-server CPU)│
│   • 腾讯 Hy-MT3-1.8B (Q4_K_M GGUF)        │
│   • KV Prefix Cache + 术语表 + 上下文      │
└───────────────────────────────────────────┘
        ▲                       ▲
        └──── ./models 挂载卷 ───┘  (首次启动由 model-init 自动下载)
```

---

## 快速开始

### 方式一：Docker Compose 直接拉取预构建镜像（推荐，免编译）

宿主机只需安装 Docker，无需安装 Node.js 或本地编译：

```bash
git clone https://github.com/Nicolas-Li-DFT/IMTtrans.git
cd IMTtrans
docker compose up -d
```

> **首次启动说明**：`model-init` 容器会自动从**国内镜像（ModelScope + `hf-mirror.com`）**下载约 2.6 GB 离线模型到本地 `./models` 目录，可通过以下命令查看实时下载进度：
> ```bash
> docker compose logs -f model-init
> ```
> 下载完成后 `imttrans-llama` 与 `imttrans-app` 会自动依次启动；以后再启动时会自动跳过下载，几秒即可就绪。

如果你在海外环境、希望直接走官方 Hugging Face / GitHub 源，可在 `.env` 中设置 `MODEL_MIRROR=global`（或运行 `MODEL_MIRROR=global docker compose up -d`）。

启动完成后用浏览器打开：
- **控制台**：`http://localhost:3456/control`
- **独立大屏**：`http://localhost:3456/display`（拖到会议室副屏 / 投影仪，按 `F` 全屏）

> **双屏与手机遥控建议**：麦克风拾音在本机 `http://localhost:3456` 开启；同局域网的手机或平板可访问 `http://<宿主机局域网IP>:3456/control` 随时调整字号、位置、清屏或临时加术语表，大屏全程不出现鼠标。

### 方式二：本地从源码自行构建 Docker 镜像

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

### 方式三：宿主机 Node.js 直接运行（Windows / Linux / macOS）

需要 Node.js >= 20：

```bash
npm install
npm run setup     # 默认走国内镜像 (MODEL_MIRROR=cn)，海外可设 MODEL_MIRROR=global
npm start         # Windows 下也可直接双击 start.bat
```

按需下载额外可选 ASR 模型：

```bash
npm run setup -- --parakeet   # 增补 NVIDIA Parakeet-TDT 0.6B v2（极速纯英）
npm run setup -- --nemotron   # 增补 NVIDIA Nemotron 3.5 0.6B 多语流式模型
npm run setup -- --all        # 下载全部可选模型
```

运行全链路自检（ASR + Hy-MT3 + WebSocket 端到端测试）：

```bash
npm test
```

---

## 大屏端 (`/display`) 快捷键

| 按键 | 功能 |
| :--- | :--- |
| `F` | 切换全屏 |
| `Space` | 开始 / 停止本机麦克风拾音 |
| `S` | 打开 / 收起快速设置侧边栏 |
| `P` | 暂停 / 恢复翻译 |
| `C` | 清空当前屏幕字幕 |
| `+` / `-` | 实时放大 / 缩小译文字号 |

---

## 环境变量配置（`.env`）

复制 [`.env.example`](./.env.example) 为 `.env` 即可按需调整：

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `IMTTRANS_IMAGE` | `ghcr.io/nicolas-li-dft/imttrans:latest` | 预构建 Docker 镜像地址 |
| `MODEL_MIRROR` | `cn` | `cn`（ModelScope + `hf-mirror.com`）或 `global`（官方源） |
| `HF_ENDPOINT` | *(空)* | 自定义 Hugging Face 镜像站地址 |
| `PORT` | `3456` | 宿主机暴露的 Web 与 WebSocket 端口 |
| `MT_THREADS` | `12` | `llama-server` 生成阶段 CPU 线程数 |
| `MT_BATCH_THREADS` | `14` | `llama-server` 提示词预填充 CPU 线程数 |
| `ASR_ONLINE_THREADS` | `2` | 流式草稿 ASR CPU 线程数 |
| `ASR_OFFLINE_THREADS` | `4` | 高精度定稿 ASR（`Qwen3-ASR`）CPU 线程数 |

---

## 开源协议与第三方模型声明

- **本项目源码**：采用 [MIT License](./LICENSE) 开源。
- **运行时自动下载的模型与推理引擎**（不随本仓库或 Docker 镜像分发）遵循各自上游协议：
  - [Tencent Hy-MT3-1.8B](https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF)（Apache-2.0）
  - [Qwen3-ASR-0.6B](https://huggingface.co/csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25) 与 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)（Apache-2.0）
  - [llama.cpp](https://github.com/ggml-org/llama.cpp)（MIT）
  - [Silero VAD](https://github.com/snakers4/silero-vad)（MIT）
