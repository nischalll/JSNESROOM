/* ================================================================
   NES ROOM — lockstep.js  (delay-based lockstep netcode)

   Both browsers run the same deterministic emulator. They stay identical as
   long as frame N sees the same buttons on both sides, so:
     • local buttons sampled now are scheduled `delay` frames ahead and sent;
     • frame N runs only once both players' buttons for N are known;
     • if the peer's buttons are late we wait — we never guess.

   No DOM or WebRTC in here: the caller supplies send / readInput / runFrame.

   Packets (unreliable, unordered channel, little endian):
     INPUT [1][epoch u8][sender's frame u32][ack u32][start u32][count u8][buttons u8 × count]
     PING  [2][epoch u8][timestamp f64]      PONG [3][epoch u8][timestamp f64]
   `ack` = how many of the receiver's inputs the sender has. Every INPUT packet
   repeats everything not yet acked, so lost packets need no retransmission.
================================================================ */
(function (root) {
  const PKT_INPUT = 1, PKT_PING = 2, PKT_PONG = 3;
  const INPUT_HEADER = 15;

  const FRAME_MS = 1000 / 60;
  const RING = 256;              // input history; far more than can be in flight
  const MAX_PER_PACKET = 64;
  const MIN_DELAY = 2, MAX_DELAY = 15, START_DELAY = 4;
  const PING_EVERY_MS = 250;
  const LOWER_DELAY_AFTER_MS = 3000;      // when 1 frame too long: come down slowly so it doesn't flap
  const LOWER_DELAY_FAST_MS = 400;        // when way too long, e.g. after a loading hiccup
  const MAX_BACKLOG_MS = 100;    // don't fast-forward through long hiccups

  /**
   * Decides how many frames are due. On a ~60 Hz screen that must be exactly one per refresh:
   * going by the clock alone, tiny timing jitter turns 1,1,1 into 0,2,1, which feels like lag.
   * So the leftover time is nudged towards half a frame, as far as possible from both mistakes.
   */
  class FrameClock {
    constructor() { this.last = null; this.due = FRAME_MS / 2; this.refresh = FRAME_MS; this.held = false; }
    advance(now, speed = 1) {
      const dt = this.last === null ? 0 : now - this.last;
      if (this.last !== null) this.refresh += (Math.min(dt, 50) - this.refresh) * 0.05;
      this.last = now;
      if (Math.abs(this.refresh - FRAME_MS) < FRAME_MS * 0.05) this.due += (FRAME_MS / 2 - this.due) * 0.01;
      // After waiting for the peer, run exactly one frame: catching up would only run into the next wait.
      this.due = this.held ? FRAME_MS * 1.5 : Math.min(MAX_BACKLOG_MS, this.due + dt * speed);
      this.held = false;
    }
    get ready() { return !this.held && this.due >= FRAME_MS; }
    ran() { this.due -= FRAME_MS; }
    /** The peer's buttons aren't here yet: try again on the next tick. */
    hold() { this.held = true; }
  }

  const UP = 16, DOWN = 32, LEFT = 64, RIGHT = 128, DPAD = 240;
  const MAX_QUEUED = 10;         // after a long wait, old presses are stale

  /**
   * Buttons between the player and the emulator. Fighting games read special moves frame by frame:
   * down, down+left, left must arrive as three steps even if two happen within one frame. So changes
   * wait in line, and a frame takes at most one d-pad change and one change of any other button.
   */
  class InputQueue {
    constructor() { this.clear(); }
    clear() { this.raw = 0; this.last = 0; this.out = 0; this.queue = []; this.lost = 0; }

    /** mask = every button held right now, from all devices together */
    set(mask) {
      if (mask === this.raw) return;
      const pressed = mask & ~this.raw;
      this.raw = mask;
      // A real NES d-pad can't press opposite sides and games misbehave if it does: the newest wins.
      for (const [a, b] of [[UP, DOWN], [LEFT, RIGHT]]) {
        if ((mask & a) && (mask & b)) {
          if (pressed & a) this.lost = this.lost & ~a | b;
          else if (pressed & b) this.lost = this.lost & ~b | a;
        } else this.lost &= ~(a | b);
      }
      const clean = mask & ~this.lost;
      if (clean === this.last) return;
      this.last = clean;
      this.queue.push(clean);
      if (this.queue.length > MAX_QUEUED) this.queue.shift();
    }

    /** Buttons for the next frame. */
    next() {
      let changed = 0;
      while (this.queue.length) {
        const diff = this.queue[0] ^ this.out;
        if ((diff & changed) || ((diff & DPAD) && (changed & DPAD))) break;
        changed |= diff;
        this.out = this.queue.shift();
      }
      return this.out;
    }
  }

  class Lockstep {
    /**
     * player    1 | 2 (which controller is local)
     * epoch     u8, changes on every (re)sync; packets from other epochs are ignored
     * send      (Uint8Array) => void
     * readInput () => u8 button bitmask, called once per scheduled frame
     * runFrame  (frame, p1Bits, p2Bits) => void
     * previous  optional Lockstep to inherit the measured delay from
     */
    constructor({ player, epoch, send, readInput, runFrame, previous }) {
      this.player = player;
      this.epoch = epoch & 255;
      this.send = send;
      this.readInput = readInput;
      this.runFrame = runFrame;

      this.frame = 0;                       // next frame to run
      this.local = new Uint8Array(RING);
      this.remote = new Uint8Array(RING);
      this.localCount = 0;                  // local inputs known for frames [0, localCount)
      this.remoteCount = 0;
      this.ackedCount = 0;                  // how many local inputs the peer has

      this.delay = previous ? previous.delay : START_DELAY;
      this.rtt = previous ? previous.rtt : null;
      this.rttVar = previous ? previous.rttVar : 0;
      this.recentRtt = [];
      this.lowerSince = null;

      this.peerFrame = 0;
      this.peerFrameAt = null;
      this.ahead = 0;                       // smoothed frames we lead the peer by

      this.clock = new FrameClock();
      this.lastSend = -Infinity;
      this.lastPing = -Infinity;
      this.stalledSince = null;
      this.stalls = 0;
    }

    stalledFor(now) { return this.stalledSince === null ? 0 : now - this.stalledSince; }

    /** Call often (every animation frame). Runs however many frames are due. */
    tick(now) {
      this.clock.advance(now, this._speed(now));

      let sampled = false;
      while (this.clock.ready) {
        // Read the buttons right when a frame is due, not after the previous one: that would add a frame of lag.
        sampled = this._scheduleLocal() || sampled;
        if (this.frame >= this.remoteCount) {
          if (this.stalledSince === null) { this.stalledSince = now; this.stalls++; }
          this.clock.hold();
          break;
        }
        this.stalledSince = null;
        const i = this.frame % RING;
        const mine = this.local[i], theirs = this.remote[i];
        const f = this.frame++;
        this.clock.ran();
        if (this.player === 1) this.runFrame(f, mine, theirs);
        else this.runFrame(f, theirs, mine);
      }

      if (now - this.lastPing >= PING_EVERY_MS) {
        this.lastPing = now;
        this._sendTime(PKT_PING, now);
      }
      if (sampled || now - this.lastSend >= FRAME_MS) {
        this.lastSend = now;
        this._sendInputs();
      }
    }

    receive(u8, now) {
      if (u8.length < 2 || u8[1] !== this.epoch) return;
      const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      if (u8[0] === PKT_PING && u8.length === 10) this._sendTime(PKT_PONG, dv.getFloat64(2, true));
      else if (u8[0] === PKT_PONG && u8.length === 10) this._onRtt(now - dv.getFloat64(2, true), now);
      else if (u8[0] === PKT_INPUT && u8.length >= INPUT_HEADER) this._onInputs(u8, dv, now);
    }

    // ── internals ───────────────────────────────────────────────
    _scheduleLocal() {
      let added = false;
      // A longer delay fills several frames here; a shorter one skips sampling until we catch up.
      while (this.localCount <= this.frame + this.delay) {
        this.local[this.localCount++ % RING] = this.readInput();
        added = true;
      }
      return added;
    }

    _sendInputs() {
      const start = this.ackedCount;
      const count = Math.min(this.localCount - start, MAX_PER_PACKET);
      const pkt = new Uint8Array(INPUT_HEADER + count);
      const dv = new DataView(pkt.buffer);
      pkt[0] = PKT_INPUT;
      pkt[1] = this.epoch;
      dv.setUint32(2, this.frame, true);
      dv.setUint32(6, this.remoteCount, true);
      dv.setUint32(10, start, true);
      pkt[14] = count;
      for (let i = 0; i < count; i++) pkt[INPUT_HEADER + i] = this.local[(start + i) % RING];
      this.send(pkt);
    }

    _sendTime(type, t) {
      const pkt = new Uint8Array(10);
      pkt[0] = type;
      pkt[1] = this.epoch;
      new DataView(pkt.buffer).setFloat64(2, t, true);
      this.send(pkt);
    }

    _onInputs(u8, dv, now) {
      const peerFrame = dv.getUint32(2, true);
      const ack = dv.getUint32(6, true);
      const start = dv.getUint32(10, true);
      const count = u8[14];
      if (u8.length !== INPUT_HEADER + count) return;

      if (peerFrame >= this.peerFrame) { this.peerFrame = peerFrame; this.peerFrameAt = now; }
      if (ack > this.ackedCount && ack <= this.localCount) this.ackedCount = ack;

      // Only extend contiguously, and never overwrite frames that haven't run yet.
      if (start > this.remoteCount) return;
      const end = Math.min(start + count, this.frame + RING);
      while (this.remoteCount < end) {
        this.remote[this.remoteCount % RING] = u8[INPUT_HEADER + this.remoteCount - start];
        this.remoteCount++;
      }
    }

    /** Pick the smallest delay that hides one-way latency plus jitter. */
    _onRtt(sample, now) {
      if (!(sample >= 0)) return;
      // Median of the last three: one hiccup must not add seconds of extra delay, a slower network still counts.
      this.recentRtt = [...this.recentRtt.slice(-2), sample];
      if (this.recentRtt.length === 3) sample = [...this.recentRtt].sort((a, b) => a - b)[1];
      if (this.rtt === null) { this.rtt = sample; this.rttVar = sample / 4; }
      else {
        this.rttVar += (Math.abs(sample - this.rtt) - this.rttVar) / 4;
        this.rtt += (sample - this.rtt) / 8;
      }
      const wanted = Math.ceil((this.rtt / 2 + 2 * this.rttVar) / FRAME_MS) + 1;
      const target = Math.max(MIN_DELAY, Math.min(MAX_DELAY, wanted));
      if (target >= this.delay) {
        this.lowerSince = null;
        this.delay = Math.min(target, this.delay + 2);
      } else if (this.lowerSince === null) {
        this.lowerSince = now;
      } else if (now - this.lowerSince >= (this.delay - target > 1 ? LOWER_DELAY_FAST_MS : LOWER_DELAY_AFTER_MS)) {
        this.delay--;
        this.lowerSince = now;
      }
    }

    /** Whoever is ahead runs up to 5% slower, so clocks converge without visible stalls. */
    _speed(now) {
      if (this.peerFrameAt === null || this.rtt === null) return 1;
      const peerNow = this.peerFrame + (now - this.peerFrameAt + this.rtt / 2) / FRAME_MS;
      // +1: the peer reports its frame count after running a frame, ours is read just before
      this.ahead += (this.frame + 1 - peerNow - this.ahead) * 0.05;
      return this.ahead > 0.5 ? 1 - Math.min(0.05, (this.ahead - 0.5) * 0.02) : 1;
    }
  }

  /** Same interface as Lockstep for a game with no peer: just runs frames at 60 fps. */
  class SoloSession {
    constructor({ readInput, runFrame }) {
      this.readInput = readInput;
      this.runFrame = runFrame;
      this.frame = 0;
      this.clock = new FrameClock();
    }
    stalledFor() { return 0; }
    receive() {}
    tick(now) {
      this.clock.advance(now);
      while (this.clock.ready) {
        this.clock.ran();
        this.runFrame(this.frame++, this.readInput(), 0);
      }
    }
  }

  root.InputQueue = InputQueue;
  root.Lockstep = Lockstep;
  root.SoloSession = SoloSession;
  if (typeof module === 'object' && module.exports) module.exports = Lockstep;
})(typeof globalThis !== 'undefined' ? globalThis : this);
