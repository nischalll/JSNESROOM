/* ================================================================
   NES ROOM — gamepad.js

   Turns browser Gamepad API state into an 8-bit NES button mask.
   Every physical control gets a token:
     b<N>   button N          a<N>- / a<N>+   axis N pushed to one side
     h0..h3 d-pad (up/right/down/left) on pads that report it as a "hat" axis
================================================================ */
(function (root) {
  const DEADZONE = 0.5;
  const DIAGONAL = 0.38;         // left stick: eight equal 45° directions, so diagonals are easy to hit
  const HAT_AXIS = 9;
  const STORAGE_KEY = 'nesroom-gamepads';

  // Index = NES button: A, B, SELECT, START, UP, DOWN, LEFT, RIGHT
  const STANDARD = [
    ['b0', 'b1'], ['b2', 'b3'], ['b8'], ['b9'],
    ['a1-', 'b12'], ['a1+', 'b13'], ['a0-', 'b14'], ['a0+', 'b15'],
  ];

  /** Best guess for controllers the browser doesn't recognise. */
  function guessMapping(pad) {
    // 8-button SNES-style pads and raw Xbox-style pads (11 buttons) use 6/7; most others use 8/9.
    const n = pad.buttons.length;
    const [select, start] = n <= 8 || n === 11 ? ['b6', 'b7'] : ['b8', 'b9'];
    return [
      ['b0', 'b1'], ['b2', 'b3'], [select], [start],
      ['a1-', 'h0'], ['a1+', 'h2'], ['a0-', 'h3'], ['a0+', 'h1'],
    ];
  }

  function readTokens(pad, state, stick) {
    const out = new Set();
    const tilt = stick && !state.hats.has(0) && !state.hats.has(1) ? Math.hypot(pad.axes[0], pad.axes[1]) : 0;
    pad.buttons.forEach((b, i) => { if (b.pressed || b.value > DEADZONE) out.add('b' + i); });
    pad.axes.forEach((v, i) => {
      if (state.hats.has(i)) {
        // Eight directions spread over -1…1, clockwise from up. Outside that range = released.
        // An exact 0 is what browsers report before the hat is first touched.
        if (v < -1.01 || v > 1.01 || v === 0) return;
        const dir = Math.round((v + 1) * 3.5);
        if (dir === 7 || dir <= 1) out.add('h0');
        if (dir >= 1 && dir <= 3) out.add('h1');
        if (dir >= 3 && dir <= 5) out.add('h2');
        if (dir >= 5) out.add('h3');
      } else if (i < 2 && tilt > DEADZONE) {
        if (Math.abs(v) > tilt * DIAGONAL) out.add(`a${i}${v < 0 ? '-' : '+'}`);
      } else if (v < -DEADZONE) out.add(`a${i}-`);
      else if (v > DEADZONE) out.add(`a${i}+`);
    });
    return out;
  }

  /**
   * Some pads (typically on Linux) report the d-pad as their last two axes, which only ever read
   * exactly -1, 0 or 1. Analog triggers can sit there too, but they rest at -1 or show in-between values.
   */
  function dpadAxesMask(pad, state) {
    const y = pad.axes.length - 1, x = y - 1;
    if (x < 2 || state.hats.has(y) || state.analog.has(x) || state.analog.has(y)) return 0;
    const vx = pad.axes[x], vy = pad.axes[y];
    return (vy === -1 ? 16 : 0) | (vy === 1 ? 32 : 0) | (vx === -1 ? 64 : 0) | (vx === 1 ? 128 : 0);
  }

  class GamepadInput {
    constructor() {
      this.last = new Map();      // pad index → tokens down at the previous poll
      this.state = new Map();     // pad index → what we've learned about its axes
      this.blocked = new Map();   // pad index → tokens ignored until released
      try { this.custom = JSON.parse(localStorage.getItem(STORAGE_KEY)) || {}; }
      catch (_) { this.custom = {}; }
    }

    /** Returns { mask, pressed: [{ id, index, token }] }; `pressed` lists controls that just went down.
     *  remapping: read each stick axis on its own, so a slightly crooked push counts as one direction. */
    poll(pads, remapping = false) {
      let mask = 0;
      const pressed = [], seen = new Set();
      for (const pad of pads) {
        if (!pad || !pad.connected) continue;
        seen.add(pad.index);
        const state = this._learnAxes(pad);
        const now = readTokens(pad, state, !remapping);
        const before = this.last.get(pad.index) || now;
        for (const token of now) if (!before.has(token)) pressed.push({ id: pad.id, index: pad.index, token });
        this.last.set(pad.index, now);

        const blocked = this.blocked.get(pad.index);
        if (blocked) for (const token of blocked) if (!now.has(token)) blocked.delete(token);

        const custom = this.custom[pad.id];
        const map = custom || (pad.mapping === 'standard' ? STANDARD : guessMapping(pad));
        if (!custom && pad.mapping !== 'standard') mask |= dpadAxesMask(pad, state);
        map.forEach((tokens, btn) => {
          if (tokens.some(t => now.has(t) && !(blocked && blocked.has(t)))) mask |= 1 << btn;
        });
      }
      for (const index of this.last.keys()) {
        if (!seen.has(index)) { this.last.delete(index); this.state.delete(index); this.blocked.delete(index); }
      }
      return { mask, pressed };
    }

    _learnAxes(pad) {
      let state = this.state.get(pad.index);
      if (!state || state.id !== pad.id) {   // new, or a different controller took this slot
        this.last.delete(pad.index);
        this.blocked.delete(pad.index);
        state = { id: pad.id, hats: new Set(), analog: new Set() };
        this.state.set(pad.index, state);
        if (pad.mapping !== 'standard') {
          if (pad.axes.length > HAT_AXIS) state.hats.add(HAT_AXIS);
          pad.axes.forEach((v, i) => { if (v !== 0) state.analog.add(i); });
        }
      }
      if (pad.mapping !== 'standard') {
        pad.axes.forEach((v, i) => {
          if (Math.abs(v) > 1.01) state.hats.add(i);       // only a released hat reads out of range
          if (v !== 0 && Math.abs(v) !== 1) state.analog.add(i);
        });
      }
      return state;
    }

    /** False when we're guessing the layout, so the player may need to remap. */
    isKnown(pad) { return pad.mapping === 'standard' || !!this.custom[pad.id]; }

    /** The 8 token lists in use for this controller right now. */
    mappingFor(pad) {
      if (this.custom[pad.id]) return this.custom[pad.id].map(t => t || []);
      if (pad.mapping === 'standard') return STANDARD;
      const map = guessMapping(pad), state = this.state.get(pad.index);
      const y = pad.axes.length - 1, x = y - 1;
      // Same rule as dpadAxesMask: keep that d-pad working once the player customises one button.
      if (state && x >= 2 && ![x, y].some(i => state.hats.has(i) || state.analog.has(i))) {
        [`a${y}-`, `a${y}+`, `a${x}-`, `a${x}+`].forEach((t, i) => map[4 + i].push(t));
      }
      return map;
    }

    /** Back to the built-in layout. */
    resetMapping(id) {
      delete this.custom[id];
      this._save();
    }

    /** map: array of 8 token lists (empty = not on this controller), remembered for this controller model. */
    setMapping(id, map) {
      this.custom[id] = map;
      this._save();
    }

    _save() {
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(this.custom)); } catch (_) {}
      // Whatever is still held from remapping shouldn't act in the game.
      for (const [index, tokens] of this.last) this.blocked.set(index, new Set(tokens));
    }
  }

  const STANDARD_NAMES = ['Bottom button', 'Right button', 'Left button', 'Top button', 'L1', 'R1', 'L2', 'R2',
    'Select', 'Start', 'Left stick click', 'Right stick click', 'D-pad ↑', 'D-pad ↓', 'D-pad ←', 'D-pad →', 'Home'];

  /** What to call a control on screen. Positions, because every brand prints different letters. */
  GamepadInput.tokenName = (token, standard) => {
    const n = parseInt(token.slice(1), 10);
    if (token[0] === 'h') return 'D-pad ' + '↑→↓←'[n];
    if (token[0] === 'b') return (standard && STANDARD_NAMES[n]) || 'Button ' + (n + 1);
    const arrow = (n % 2 ? '↑↓' : '←→')[token.endsWith('+') ? 1 : 0];
    if (n < 2) return 'Stick ' + arrow;
    return standard && n < 4 ? 'Right stick ' + arrow : `Axis ${n + 1}${token.slice(-1)}`;
  };

  root.GamepadInput = GamepadInput;
  if (typeof module === 'object' && module.exports) module.exports = GamepadInput;
})(typeof globalThis !== 'undefined' ? globalThis : this);
