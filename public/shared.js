export const THEME_PRESETS = {
  cinema: {
    bgColor: '#07090f',
    bgOpacity: 100,
    textColor: '#f8fafc',
    sourceColor: '#94a3b8',
    draftColor: '#93c5fd',
    textShadow: true,
  },
  dark: {
    bgColor: '#000000',
    bgOpacity: 100,
    textColor: '#ffffff',
    sourceColor: '#a1a1aa',
    draftColor: '#fcd34d',
    textShadow: true,
  },
  light: {
    bgColor: '#f8fafc',
    bgOpacity: 100,
    textColor: '#0f172a',
    sourceColor: '#475569',
    draftColor: '#2563eb',
    textShadow: false,
  },
  'chroma-green': {
    bgColor: '#00ff00',
    bgOpacity: 100,
    textColor: '#ffffff',
    sourceColor: '#f1f5f9',
    draftColor: '#fef08a',
    textShadow: true,
  },
  'chroma-blue': {
    bgColor: '#0000ff',
    bgOpacity: 100,
    textColor: '#ffffff',
    sourceColor: '#f1f5f9',
    draftColor: '#fef08a',
    textShadow: true,
  },
};

export const FONT_FAMILIES = {
  system: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  noto: '"Noto Sans SC", "Source Han Sans SC", "Microsoft YaHei", sans-serif',
  serif: '"Source Han Serif SC", "Songti SC", "SimSun", Georgia, serif',
  mono: '"JetBrains Mono", "Cascadia Code", Consolas, "Microsoft YaHei", monospace',
};

export function hexToRgba(hex, opacityPct) {
  const clean = (hex || '#000000').replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const n = parseInt(full, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const a = Math.max(0, Math.min(1, Number(opacityPct ?? 100) / 100));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export class MicStreamer {
  constructor({ onChunk, onLevel, onError }) {
    this.onChunk = onChunk;
    this.onLevel = onLevel;
    this.onError = onError;
    this.stream = null;
    this.ctx = null;
    this.node = null;
    this.active = false;
  }

  static isSupported() {
    return Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.AudioContext);
  }

  async listDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === 'audioinput');
  }

  async start(deviceId = '', opts = {}) {
    if (this.active) return;
    if (!MicStreamer.isSupported()) {
      throw new Error('当前浏览器地址不支持麦克风采集，请在本机 http://localhost 页面开启拾音');
    }

    const audioConstraints = {
      channelCount: 1,
      // Default OFF for conference subtitle screens: WebRTC AEC/NS aggressively clips soft consonants & swallowed endings
      echoCancellation: Boolean(opts.echoCancellation),
      noiseSuppression: Boolean(opts.noiseSuppression),
      autoGainControl: opts.autoGainControl !== false,
    };
    if (deviceId) {
      audioConstraints.deviceId = { exact: deviceId };
    }

    this.stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
    this.ctx = new AudioContext();
    await this.ctx.audioWorklet.addModule('/worklet.js');

    const src = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, 'pcm-16k-processor');
    this.node.port.onmessage = (ev) => {
      if (!this.active) return;
      const { pcm, rms } = ev.data;
      if (this.onLevel) this.onLevel(rms);
      if (this.onChunk) this.onChunk(pcm);
    };

    // Route through a muted GainNode so Chrome always keeps the worklet audio graph ticking
    const silentGain = this.ctx.createGain();
    silentGain.gain.value = 0;
    src.connect(this.node);
    this.node.connect(silentGain);
    silentGain.connect(this.ctx.destination);

    this.active = true;
  }

  stop() {
    this.active = false;
    if (this.node) {
      this.node.port.onmessage = null;
      this.node.disconnect();
      this.node = null;
    }
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    if (this.onLevel) this.onLevel(0);
  }
}

export function connectWs({ onMessage, onStatus }) {
  let ws = null;
  let closed = false;
  let timer = null;

  function open() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}/ws`);
    ws.binaryType = 'arraybuffer';

    ws.addEventListener('open', () => {
      if (onStatus) onStatus(true);
    });
    ws.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') {
        try {
          onMessage(JSON.parse(ev.data));
        } catch {
          // ignore malformed frame
        }
      }
    });
    ws.addEventListener('close', () => {
      if (onStatus) onStatus(false);
      if (!closed) {
        timer = setTimeout(open, 1200);
      }
    });
    ws.addEventListener('error', () => {
      try { ws.close(); } catch {}
    });
  }

  open();

  return {
    sendJson(obj) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(obj));
      }
    },
    sendBinary(buf) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(buf);
      }
    },
    close() {
      closed = true;
      clearTimeout(timer);
      if (ws) ws.close();
    },
  };
}
