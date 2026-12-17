// AudioWorkletProcessor: resamples arbitrary mic sampleRate -> 16kHz Int16 PCM in 100ms chunks
class Pcm16kProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.chunkSamples = 1600; // 100ms @ 16kHz
    this.outBuf = new Int16Array(this.chunkSamples);
    this.outIdx = 0;
    this.ratio = sampleRate / this.targetRate;
    this.phase = 0;
    this.lastSample = 0;
    this.sumSq = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;
    const ch = input[0];
    const len = ch.length;

    // Continuous fractional linear interpolation from native sampleRate to 16kHz
    let pos = this.phase;
    while (pos < len) {
      const i0 = Math.floor(pos);
      const frac = pos - i0;
      const s0 = i0 < 0 ? this.lastSample : ch[i0];
      const s1 = i0 + 1 < len ? ch[i0 + 1] : s0;
      const sample = s0 + (s1 - s0) * frac;

      const clamped = Math.max(-1, Math.min(1, sample));
      this.sumSq += clamped * clamped;
      this.outBuf[this.outIdx++] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);

      if (this.outIdx >= this.chunkSamples) {
        const rms = Math.sqrt(this.sumSq / this.chunkSamples);
        const copy = this.outBuf.slice();
        this.port.postMessage({ pcm: copy.buffer, rms }, [copy.buffer]);
        this.outIdx = 0;
        this.sumSq = 0;
      }
      pos += this.ratio;
    }

    this.lastSample = ch[len - 1];
    this.phase = pos - len;
    return true;
  }
}

registerProcessor('pcm-16k-processor', Pcm16kProcessor);
