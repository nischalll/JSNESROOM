/* ================================================================
   NES ROOM — audio.js

   Buffer between the emulator (always 48 kHz, so both players stay identical) and the
   sound card (often 44.1 kHz). It converts the rate and plays up to 2% faster or slower
   to stay about `target` samples behind: sound is neither late nor broken up.
================================================================ */
(function (root) {
  const SOURCE_RATE = 48000;
  const SIZE = 16384;            // power of two
  const FRAME = 800;             // samples the emulator adds per frame

  class SoundBuffer {
    constructor(outputRate, blockSize) {
      this.ratio = SOURCE_RATE / outputRate;
      this.need = blockSize * this.ratio;
      this.target = this.need + 2 * FRAME;   // one block, plus room for uneven frames
      this.left = new Float32Array(SIZE);
      this.right = new Float32Array(SIZE);
      this.clear();
    }

    clear() { this.read = 0; this.write = 0; this.playing = false; this.level = this.target; }

    push(l, r) {
      if (this.write - this.read >= SIZE - 2) this.read = this.write - this.target;
      const i = this.write++ & (SIZE - 1);
      this.left[i] = l;
      this.right[i] = r;
    }

    pull(L, R) {
      let have = this.write - this.read;
      if (!this.playing && have >= this.target) { this.playing = true; this.level = have; }
      if (have > this.target * 2.5) { this.read = this.write - this.target; have = this.level = this.target; }  // after a hiccup
      this.level += (have - this.level) * 0.1;
      const drift = Math.max(-0.02, Math.min(0.02, (this.level - this.target) / this.target * 0.05));
      const step = this.ratio * (1 + drift);
      for (let i = 0; i < L.length; i++) {
        const whole = Math.floor(this.read);
        if (this.playing && whole + 1 >= this.write) this.playing = false;   // ran dry: refill before resuming
        if (!this.playing) { L[i] = R[i] = 0; continue; }
        const a = whole & (SIZE - 1), b = (whole + 1) & (SIZE - 1), t = this.read - whole;
        L[i] = this.left[a] + (this.left[b] - this.left[a]) * t;
        R[i] = this.right[a] + (this.right[b] - this.right[a]) * t;
        this.read += step;
      }
    }
  }

  root.SoundBuffer = SoundBuffer;
  if (typeof module === 'object' && module.exports) module.exports = SoundBuffer;
})(typeof globalThis !== 'undefined' ? globalThis : this);
