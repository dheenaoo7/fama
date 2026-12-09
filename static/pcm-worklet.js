// Downsamples mic audio to 16 kHz mono PCM16 and posts ~100 ms chunks.
class PcmWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0;          // fractional read position into the input stream
    this.out = new Int16Array(1600);
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    let level = 0;
    // Box-filter + decimate: average the input samples that fall into each output sample.
    while (this.pos < ch.length) {
      const start = Math.floor(this.pos);
      const end = Math.min(ch.length, Math.floor(this.pos + this.ratio));
      let sum = 0, cnt = 0;
      for (let i = start; i < Math.max(end, start + 1); i++) { sum += ch[i]; cnt++; }
      const s = Math.max(-1, Math.min(1, sum / cnt));
      level = Math.max(level, Math.abs(s));
      this.out[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.n === this.out.length) {
        this.port.postMessage(this.out.buffer.slice(0));
        this.n = 0;
      }
      this.pos += this.ratio;
    }
    this.pos -= ch.length;
    this.port.postMessage({ level });
    return true;
  }
}
registerProcessor("pcm-worklet", PcmWorklet);
