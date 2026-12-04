// Detects who is talking by sampling audio levels from each MediaStream.

export class SpeakingMonitor {
  #ctx = null;
  #watched = new Map(); // id -> { source, analyser, buf, speaking, lastLoud, streamTracks }
  #timer = null;

  /** @param {(id: string, speaking: boolean) => void} onChange */
  constructor(onChange, { threshold = 0.018, holdMs = 350 } = {}) {
    this.onChange = onChange;
    this.threshold = threshold;
    this.holdMs = holdMs;
  }

  #context() {
    if (!this.#ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      this.#ctx = new AC();
    }
    if (this.#ctx.state === 'suspended') this.#ctx.resume().catch(() => {});
    return this.#ctx;
  }

  /** Start (or restart) watching a stream; safe to call again when tracks change. */
  watch(id, stream) {
    this.unwatch(id);
    if (!stream || stream.getAudioTracks().length === 0) return;
    const ctx = this.#context();
    if (!ctx) return;
    try {
      const source = ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      this.#watched.set(id, { source, analyser, buf: new Float32Array(analyser.fftSize), speaking: false, lastLoud: 0 });
      if (!this.#timer) this.#timer = setInterval(() => this.#tick(), 100);
    } catch (e) {
      console.warn('SpeakingMonitor: cannot watch', id, e);
    }
  }

  unwatch(id) {
    const w = this.#watched.get(id);
    if (!w) return;
    try { w.source.disconnect(); } catch {}
    this.#watched.delete(id);
    if (w.speaking) this.onChange(id, false);
    if (this.#watched.size === 0 && this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  #tick() {
    const now = performance.now();
    for (const [id, w] of this.#watched) {
      w.analyser.getFloatTimeDomainData(w.buf);
      let sum = 0;
      for (let i = 0; i < w.buf.length; i++) sum += w.buf[i] * w.buf[i];
      const rms = Math.sqrt(sum / w.buf.length);
      if (rms > this.threshold) w.lastLoud = now;
      const speaking = now - w.lastLoud < this.holdMs;
      if (speaking !== w.speaking) {
        w.speaking = speaking;
        this.onChange(id, speaking);
      }
    }
  }

  destroy() {
    for (const id of [...this.#watched.keys()]) this.unwatch(id);
    this.#ctx?.close().catch(() => {});
    this.#ctx = null;
  }
}
