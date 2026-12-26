/* ================================================================
   NES ROOM — touch.js

   On-screen controller. Each finger is tracked separately:
     • a finger that lands on the d-pad steers it until lifted, even if it slides off;
     • any other finger presses whatever is under it, so you can roll from B to A,
       or rest a thumb between them to press both.
   Elements are marked up with data-pad="dpad" and data-btn="<NES button number>".
================================================================ */
(function (root) {
  const UP = 1 << 4, DOWN = 1 << 5, LEFT = 1 << 6, RIGHT = 1 << 7;
  const DPAD_DEADZONE = 0.18;      // fraction of the d-pad's half-width
  const DIAGONAL = 0.42;           // sin/cos needed on an axis; ~40° wide diagonals
  const REACH = 1.22;              // round buttons react slightly outside their edge

  class TouchControls {
    constructor(el, onChange) {
      this.el = el;
      this.onChange = onChange;
      this.dpad = el.querySelector('[data-pad="dpad"]');
      this.buttons = [...el.querySelectorAll('[data-btn]')];
      this.fingers = new Map();    // pointerId → { steering, mask }
      this.mask = 0;

      const track = (e) => {
        const finger = this.fingers.get(e.pointerId);
        if (!finger) return;
        finger.mask = finger.steering ? this._dpadMask(e.clientX, e.clientY) : this._buttonMask(e.clientX, e.clientY);
        this._update();
      };
      const lift = (e) => { if (this.fingers.delete(e.pointerId)) this._update(); };

      el.addEventListener('pointerdown', (e) => {
        this.fingers.set(e.pointerId, { steering: this.dpad.contains(e.target), mask: 0 });
        try { el.setPointerCapture(e.pointerId); } catch (_) {}
        track(e);
      });
      el.addEventListener('pointermove', track);
      el.addEventListener('pointerup', lift);
      el.addEventListener('pointercancel', lift);
      // Stops iOS text selection, magnifier and double-tap zoom
      el.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
      el.addEventListener('contextmenu', (e) => e.preventDefault());
    }

    release() { this.fingers.clear(); this._update(); }

    _dpadMask(x, y) {
      const r = this.dpad.getBoundingClientRect();
      const dx = x - (r.left + r.width / 2), dy = y - (r.top + r.height / 2);
      const dist = Math.hypot(dx, dy);
      if (dist < r.width / 2 * DPAD_DEADZONE) return 0;
      const nx = dx / dist, ny = dy / dist;
      return (ny < -DIAGONAL ? UP : 0) | (ny > DIAGONAL ? DOWN : 0) |
             (nx < -DIAGONAL ? LEFT : 0) | (nx > DIAGONAL ? RIGHT : 0);
    }

    _buttonMask(x, y) {
      let mask = 0;
      for (const b of this.buttons) {
        const r = b.getBoundingClientRect();
        const dx = (x - (r.left + r.width / 2)) / (r.width / 2);
        const dy = (y - (r.top + r.height / 2)) / (r.height / 2);
        const hit = b.dataset.shape === 'pill' ? Math.abs(dx) < 1.15 && Math.abs(dy) < 1.5 : Math.hypot(dx, dy) < REACH;
        if (hit) mask |= 1 << b.dataset.btn;
      }
      return mask;
    }

    _update() {
      let mask = 0;
      for (const f of this.fingers.values()) mask |= f.mask;
      if (mask === this.mask) return;
      const pressed = mask & ~this.mask;
      this.mask = mask;
      for (const b of this.buttons) b.classList.toggle('down', !!(mask >> b.dataset.btn & 1));
      this.dpad.classList.toggle('up', !!(mask & UP));
      this.dpad.classList.toggle('dn', !!(mask & DOWN));
      this.dpad.classList.toggle('lt', !!(mask & LEFT));
      this.dpad.classList.toggle('rt', !!(mask & RIGHT));
      this.onChange(mask, pressed);
    }
  }

  root.TouchControls = TouchControls;
})(globalThis);
