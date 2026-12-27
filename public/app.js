/* ================================================================
   NES ROOM — app.js  (native WebRTC + Socket.IO signaling)
   Signaling: your server (host/join/relay). Game + ROM: P2P DataChannel.
================================================================ */

const App = (() => {

  const BTN = { A:0, B:1, SELECT:2, START:3, UP:4, DOWN:5, LEFT:6, RIGHT:7 };

  // One key per NES button, in button order: A, B, SELECT, START, UP, DOWN, LEFT, RIGHT
  const DEFAULT_KEYS = ['k', 'j', 'Shift', 'Enter', 'w', 's', 'a', 'd'];
  const KEYS_STORAGE = 'nesroom-keys';
  let keys = loadKeys();

  function loadKeys() {
    try {
      const saved = JSON.parse(localStorage.getItem(KEYS_STORAGE));
      if (Array.isArray(saved) && saved.length === 8 && saved.every(k => typeof k === 'string')) return saved;
    } catch (_) {}
    return [...DEFAULT_KEYS];
  }

  /** Caps Lock and Shift must not change which button a letter presses. */
  const keyOf = e => e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const KEY_NAMES = { ' ': 'Space', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' };
  const keyName = k => KEY_NAMES[k] || (k.length === 1 ? k.toUpperCase() : k);

  // ── Change controls ───────────────────────────────────────────
  const CONTROL_ORDER = [
    { btn: BTN.UP,     name: 'UP',     id: 'kbd-up'     },
    { btn: BTN.DOWN,   name: 'DOWN',   id: 'kbd-down'   },
    { btn: BTN.LEFT,   name: 'LEFT',   id: 'kbd-left'   },
    { btn: BTN.RIGHT,  name: 'RIGHT',  id: 'kbd-right'  },
    { btn: BTN.A,      name: 'A',      id: 'kbd-a'      },
    { btn: BTN.B,      name: 'B',      id: 'kbd-b'      },
    { btn: BTN.START,  name: 'START',  id: 'kbd-start'  },
    { btn: BTN.SELECT, name: 'SELECT', id: 'kbd-select' },
  ];
  const ctl = {
    open: false,
    tab: 'keys',         // 'keys' | 'pad'
    waiting: null,       // index in CONTROL_ORDER that takes the next press
    all: null,           // SET ALL in progress: the controls already given out
    padIndex: null,      // the gamepad used last
    ignorePadUntil: 0,   // one push of a stick must not fill two buttons
  };
  const byId = id => document.getElementById(id);

  function openControls() {
    if (!nes) return;
    ctl.open = true;
    releaseKeys();
    byId('controls-dialog').classList.remove('hidden');
    byId('ctl-online').classList.toggle('hidden', role === 'solo');   // a solo game pauses instead
    showControlsTab(document.body.classList.contains('touch') && currentPad() ? 'pad' : 'keys');
    byId('ctl-done').focus({ preventScroll: true });
    byId('controls-dialog').scrollTop = 0;
  }

  function closeControls() {
    if (!ctl.open) return;
    ctl.open = false;
    ctl.waiting = ctl.all = null;
    byId('controls-dialog').classList.add('hidden');
    document.activeElement.blur();
    if (role === 'solo' && lockstep) lockstep.clock.last = null;   // don't fast-forward through the pause
  }

  function showControlsTab(tab) {
    ctl.tab = tab;
    ctl.waiting = ctl.all = null;
    drawControls();
  }

  function currentPad() {
    const pads = navigator.getGamepads ? [...navigator.getGamepads()].filter(p => p && p.connected) : [];
    return pads.find(p => p.index === ctl.padIndex) || pads[0] || null;
  }

  /** What each NES button is set to, as lists of keys or gamepad controls. */
  function currentControls() {
    if (ctl.tab === 'keys') return keys.map(k => k ? [k] : []);
    const pad = currentPad();
    return pad ? gamepads.mappingFor(pad).map(t => [...t]) : null;
  }
  function controlName(c) {
    if (ctl.tab === 'keys') return keyName(c);
    return GamepadInput.tokenName(c, currentPad().mapping === 'standard');
  }

  function drawControls(msg, warn = false) {
    const map = currentControls();
    const waiting = ctl.waiting !== null;
    byId('ctl-tab-keys').classList.toggle('on', ctl.tab === 'keys');
    byId('ctl-tab-pad').classList.toggle('on', ctl.tab === 'pad');
    byId('ctl-idle').classList.toggle('hidden', waiting);
    byId('ctl-waiting').classList.toggle('hidden', !waiting);
    byId('ctl-skip').classList.toggle('hidden', !ctl.all);
    byId('ctl-all').classList.toggle('hidden', !map);
    byId('ctl-reset').classList.toggle('hidden', !map);
    const press = ctl.tab === 'keys' ? 'Press a new key' : 'Press a new gamepad button';
    const nameOf = btn => map[btn].slice(0, 2).map(controlName).join(' or ');
    if (!msg) {
      msg = !map ? 'No gamepad found. Connect one and press any button on it.'
        : waiting ? `${press} for ${CONTROL_ORDER[ctl.waiting].name}` + (ctl.all ? ` (${ctl.waiting + 1} of 8)` : '') +
          (map[CONTROL_ORDER[ctl.waiting].btn].length ? `. It replaces ${nameOf(CONTROL_ORDER[ctl.waiting].btn)}.` : '.')
        : 'Pick a button to change it.';
    }
    byId('ctl-msg').textContent = msg;
    byId('ctl-msg').classList.toggle('warn', warn);
    byId('ctl-list').replaceChildren(...(map ? CONTROL_ORDER : []).map((c, i) => {
      const row = document.createElement('button');
      const name = document.createElement('small'), value = document.createElement('span');
      row.className = 'ctl-row' + (i === ctl.waiting ? ' waiting' : '');
      name.textContent = c.name;
      value.textContent = (nameOf(c.btn) || 'Not set') + (i === ctl.waiting ? ' → ?' : '');
      row.append(name, value);
      row.onclick = () => { ctl.all = null; ctl.waiting = i; ctl.ignorePadUntil = 0; drawControls(); };
      return row;
    }));
    keys.forEach((k, btn) => { byId(CONTROL_ORDER.find(c => c.btn === btn).id).textContent = k ? keyName(k) : '-'; });
  }

  function changeAllControls() { ctl.all = []; ctl.waiting = 0; drawControls(); }
  function cancelControl() { ctl.waiting = ctl.all = null; drawControls(); }
  function skipControl() { nextControl(); }

  function nextControl(msg) {
    if (ctl.all && ctl.waiting < CONTROL_ORDER.length - 1) { ctl.waiting++; drawControls(); return; }
    if (ctl.all) msg = 'All set!';
    ctl.waiting = ctl.all = null;
    drawControls(msg);
  }

  function saveControls(map) {
    if (ctl.tab === 'pad') { gamepads.setMapping(currentPad().id, map); return; }
    keys = map.map(c => c[0] || '');
    try { localStorage.setItem(KEYS_STORAGE, JSON.stringify(keys)); } catch (_) {}
  }

  function resetControls() {
    if (ctl.tab === 'pad') gamepads.resetMapping(currentPad().id);
    else saveControls(DEFAULT_KEYS.map(k => [k]));
    drawControls('Back to the original controls.');
  }

  /** The player pressed `control` for the button that is waiting. */
  function assignControl(control) {
    if (ctl.all && ctl.all.includes(control)) {
      drawControls(`${controlName(control)} is already used. Press another one for ${CONTROL_ORDER[ctl.waiting].name}.`, true);
      return;
    }
    const { btn, name } = CONTROL_ORDER[ctl.waiting];
    const map = currentControls(), old = map[btn];
    let msg = `${name} is now ${controlName(control)}.`;
    const other = map.findIndex((c, b) => b !== btn && c.includes(control));
    if (other >= 0) {
      // One control can't do two things. Its previous button gets ours, so nothing ends up unset.
      map[other] = map[other].filter(c => c !== control);
      if (!map[other].length) map[other] = old.filter(c => c !== control);
      const now = map[other].map(controlName).join(' or ') || 'not set';
      msg += ` ${CONTROL_ORDER.find(c => c.btn === other).name} is now ${now}.`;
    }
    map[btn] = [control];
    if (ctl.all) ctl.all.push(control);
    saveControls(map);
    nextControl(msg);
  }

  // Runs before every other key handler while the window is open.
  let swallowKeyup = null;
  window.addEventListener('keydown', e => {
    if (!ctl.open) return;
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      if (!e.repeat) { if (ctl.waiting !== null) cancelControl(); else closeControls(); }
      return;
    }
    if (ctl.waiting === null || ctl.tab !== 'keys') return;
    e.preventDefault();
    if (e.repeat) return;
    swallowKeyup = e.code;   // or releasing Space would click the focused button
    // The browser or the app already uses these: Ctrl+W would close the game.
    if (/^(Control|Alt|AltGraph|Meta|OS|CapsLock|Dead|Unidentified|Process|F\d+|[`~])$/.test(e.key) || e.ctrlKey || e.metaKey || e.altKey) {
      drawControls(`That key can't be used. Press another one for ${CONTROL_ORDER[ctl.waiting].name}.`, true);
      return;
    }
    assignControl(keyOf(e));
  }, true);
  window.addEventListener('keyup', e => {
    if (swallowKeyup === null || e.code !== swallowKeyup) return;
    swallowKeyup = null;
    e.preventDefault();
  }, true);

  // ── Gamepad ───────────────────────────────────────────────────
  const gamepads = new GamepadInput();
  let padBtns = 0;            // bitmask of gamepad buttons held right now

  function pollGamepads() {
    if (!navigator.getGamepads) return;
    const { mask, pressed } = gamepads.poll(navigator.getGamepads(), ctl.open);
    if (ctl.open) {
      padBtns = 0;
      if (document.hasFocus() && pressed.length) controlsPadPress(strongest(pressed));
      return;
    }
    // Two windows on one computer both see the pad; only the focused one may use it.
    padBtns = document.hasFocus() ? mask : 0;
    updateInput();
  }

  /** A crooked stick push reports two directions at once: take the one pushed furthest. */
  function strongest(pressed) {
    const pads = navigator.getGamepads();
    const force = ({ index, token }) => token[0] === 'a' ? Math.abs(pads[index].axes[parseInt(token.slice(1), 10)]) : 1;
    return pressed.reduce((best, p) => force(p) > force(best) ? p : best);
  }

  function controlsPadPress({ index, token }) {
    if (ctl.tab !== 'pad') {
      if (ctl.waiting === null) { ctl.padIndex = index; showControlsTab('pad'); }   // they picked up the gamepad
      return;
    }
    if (ctl.waiting === null) {
      if (ctl.padIndex !== index) { ctl.padIndex = index; drawControls(); }
      return;
    }
    const now = performance.now();
    if (now < ctl.ignorePadUntil || currentPad().index !== index) return;
    ctl.ignorePadUntil = now + 250;
    assignControl(token);
  }

  window.addEventListener('gamepadconnected', (e) => {
    document.body.classList.add('has-pad');
    logNet('log', 'Gamepad connected', { id: e.gamepad.id, mapping: e.gamepad.mapping || '(none)', buttons: e.gamepad.buttons.length, axes: e.gamepad.axes.length });
    toast(gamepads.isKnown(e.gamepad) ? '🎮 Gamepad connected' : '🎮 Gamepad connected. Wrong buttons? You can change them in game', 'success');
    if (ctl.open && ctl.tab === 'pad' && ctl.waiting === null) drawControls();
  });
  window.addEventListener('gamepaddisconnected', (e) => {
    if (ctl.open && ctl.tab === 'pad') showControlsTab('pad');
    toast('🎮 Gamepad disconnected', 'error');
  });

  // ── Touch controls ────────────────────────────────────────────
  let touchBtns = 0;          // bitmask of on-screen buttons held right now
  const touchControls = new TouchControls(document.getElementById('touch-controls'), (mask, pressed) => {
    touchBtns = mask;
    if (ctl.open) return;
    updateInput();
    if (pressed && navigator.vibrate) navigator.vibrate(8);
  });

  // Phones and tablets get the on-screen controller; hybrids get it on their first touch.
  function enableTouch() { document.body.classList.add('touch'); }
  if (window.matchMedia('(hover: none) and (pointer: coarse)').matches) enableTouch();
  window.addEventListener('touchstart', enableTouch, { once: true, passive: true });

  // ── Fullscreen ────────────────────────────────────────────────
  const fullscreenElement = () => document.fullscreenElement || document.webkitFullscreenElement;

  // Missing on iPhone, where only videos may go full screen. Pages opened from the Home Screen already are.
  const requestFullscreen = document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen;
  const isHomeScreenApp = navigator.standalone === true || window.matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;
  document.body.classList.toggle('home-screen-app', isHomeScreenApp);
  document.body.classList.toggle('needs-home-screen', !requestFullscreen && !isHomeScreenApp);

  async function toggleFullscreen() {
    const el = document.documentElement;
    if (fullscreenElement()) {
      (document.exitFullscreen || document.webkitExitFullscreen).call(document);
      return;
    }
    if (!requestFullscreen) { document.getElementById('fs-help').classList.remove('hidden'); return; }
    try {
      await requestFullscreen.call(el, { navigationUI: 'hide' });
    } catch (e) {
      logNet('warn', 'Fullscreen refused', e);
      toast('This browser did not allow full screen', 'error');
      return;
    }
    // Android only; everywhere else the player just turns the device
    if (document.body.classList.contains('touch') && screen.orientation && screen.orientation.lock) {
      screen.orientation.lock('landscape').catch(() => {});
    }
  }
  function closeFullscreenHelp() { document.getElementById('fs-help').classList.add('hidden'); }

  function onFullscreenChange() { document.body.classList.toggle('fullscreen', !!fullscreenElement()); }
  document.addEventListener('fullscreenchange', onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);

  /** Quit and reset lose progress for both players: true only on a second press within 3 seconds. */
  let armed = null, armedUntil = 0;
  function pressedTwice(action, prompt) {
    const now = performance.now();
    if (armed === action && now < armedUntil) { armed = null; return true; }
    armed = action; armedUntil = now + 3000;
    toast(prompt, 'error');
    return false;
  }

  function quitGame() {
    // Easy to hit by accident on a phone
    if (document.body.classList.contains('touch') && !pressedTwice('quit', 'Tap ✖ again to quit')) return;
    if (fullscreenElement()) toggleFullscreen();
    showWelcome();
  }

  // ── Keep the phone awake while playing ────────────────────────
  let wakeLock = null;
  async function updateWakeLock() {
    const playing = document.getElementById('screen-game').classList.contains('active');
    if (!navigator.wakeLock) return;
    try {
      if (playing && !document.hidden && (!wakeLock || wakeLock.released)) wakeLock = await navigator.wakeLock.request('screen');
      else if (!playing && wakeLock) { wakeLock.release(); wakeLock = null; }
    } catch (_) {}
  }
  document.addEventListener('visibilitychange', updateWakeLock);

  // Mobile browsers start audio suspended until the player touches something.
  function unlockAudio() {
    if (audioCtx && audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
  }
  for (const type of ['pointerup', 'touchend', 'keydown']) window.addEventListener(type, unlockAudio, { passive: true });

  // ── State ─────────────────────────────────────────────────────
  let role     = null;   // 'solo' | 'host' | 'p2'
  let myPlayer = 1;
  let roomCode = null;
  let socket   = null;   // Socket.IO — signaling only
  let pc       = null;   // RTCPeerConnection
  let dc       = null;   // RTCDataChannel, reliable (ROM, snapshots, control)
  let inputDc  = null;   // RTCDataChannel, unreliable + unordered (per-frame inputs)
  let localIceBuffer = []; // host/gather: ICE candidates bundled into offer/answer
  let nes      = null;
  let rafId    = null;
  let padTimer = null;
  let keysSetup = false;  // prevent duplicate key listeners
  let heldBtns = 0;       // bitmask of buttons physically down right now
  const input = new InputQueue();   // every change, in order, until a frame takes it
  let lockstep = null;    // current Lockstep or SoloSession (null = not playing)
  let syncEpoch = 0;      // host: bumped on every snapshot
  let myHashes = new Map(), peerHashes = new Map(); // host: frame → RAM hash, for desync checks

  // ── Debug Logging ─────────────────────────────────────────────
  let debugEnabled = false;
  function logDebug(msg) {
    if (!debugEnabled) return; // Zero overhead when panel is hidden
    
    const time = new Date().toISOString().split('T')[1].slice(0, -1);
    const line = `[${time}] [${role ? role.toUpperCase() : 'APP'}] ${msg}`;
    console.log(line);
    
    const container = document.getElementById('debug-logs');
    if (container) {
      const el = document.createElement('div');
      el.textContent = line;
      container.appendChild(el);
      // Cap at 50 logs to prevent DOM memory bloat
      while (container.childNodes.length > 50) {
        container.removeChild(container.firstChild);
      }
      container.scrollTop = container.scrollHeight;
    }
  }

  // Allow toggling debug logs at any time, even before game starts
  document.addEventListener('keydown', e => {
    if (e.key === '`' || e.key === '~') {
      debugEnabled = !debugEnabled;
      const container = document.getElementById('debug-logs');
      if (container) container.style.display = debugEnabled ? 'block' : 'none';
      logDebug(`Debug logs toggled ${debugEnabled ? 'ON' : 'OFF'}`);
    }
  });

  // STUN — NAT discovery. Game bytes never touch STUN. For strict NATs, add a TURN server here.
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
  ];

  // Signaling URL: NEVER guess ":9000" on public hosts (e.g. Vercel) — that URL does not exist.
  // Override: window.NES_SIGNAL_URL or <meta name="nes-signal-url" content="https://...">
  // Production split: static on Vercel → Socket.IO on Render (same project).
  const RENDER_SIGNAL_ORIGIN = 'https://jsnesroom.onrender.com';

  let _cachedSignalUrl;
  function inferLocalDevSignalUrl() {
    if (typeof location === 'undefined') return 'http://127.0.0.1:9000';
    if (location.protocol === 'file:') return 'http://127.0.0.1:9000';
    const h = location.hostname;
    const isLocal =
      h === 'localhost' ||
      h === '127.0.0.1' ||
      h === '[::1]' ||
      h.endsWith('.local');
    if (!isLocal) return null;
    if (location.port === '9000') return location.origin;
    const host = h === '[::1]' ? '127.0.0.1' : h;
    return `http://${host}:9000`;
  }

  /** When the static UI and Socket.IO are on different public origins (e.g. Vercel + Render). */
  function inferProductionSplitSignalUrl() {
    if (typeof location === 'undefined') return null;
    const h = location.hostname;
    if (h === 'jsnesroom.vercel.app' || h === 'www.jsnesroom.vercel.app') {
      return RENDER_SIGNAL_ORIGIN;
    }
    if (h === 'jsnesroom.onrender.com') {
      return `${location.protocol}//${location.host}`.replace(/\/$/, '');
    }
    return null;
  }

  function getSignalUrl() {
    if (_cachedSignalUrl) return _cachedSignalUrl;
    const w =
      typeof window !== 'undefined' &&
      window.NES_SIGNAL_URL &&
      String(window.NES_SIGNAL_URL).trim();
    if (w) {
      _cachedSignalUrl = w.replace(/\/$/, '');
      return _cachedSignalUrl;
    }
    const meta =
      typeof document !== 'undefined' &&
      document.querySelector('meta[name="nes-signal-url"]');
    if (meta && meta.content && String(meta.content).trim()) {
      _cachedSignalUrl = String(meta.content).trim().replace(/\/$/, '');
      return _cachedSignalUrl;
    }
    const split = inferProductionSplitSignalUrl();
    if (split) {
      _cachedSignalUrl = split;
      return _cachedSignalUrl;
    }
    const inferred = inferLocalDevSignalUrl();
    if (inferred) {
      _cachedSignalUrl = inferred;
      return _cachedSignalUrl;
    }
    return null;
  }

  /** Console-only networking logs (always on). Toggle backtick ` still controls on-screen debug panel. */
  function logNet(level, ...args) {
    const prefix = '[NESROOM]';
    if (level === 'warn') console.warn(prefix, ...args);
    else if (level === 'error') console.error(prefix, ...args);
    else console.log(prefix, ...args);
  }

  function warnIfInsecureSignalOnHttpsPage(signalUrl) {
    try {
      if (typeof location === 'undefined' || !signalUrl) return;
      if (location.protocol === 'https:' && /^http:\/\//i.test(signalUrl)) {
        logNet(
          'warn',
          'Page is HTTPS but signaling URL is HTTP — the browser may block the connection. Use an https:// signaling URL.',
          { signalUrl }
        );
      }
    } catch (_) {}
  }

  const NO_SIGNAL_MSG =
    'Signaling URL unknown for this host. Set window.NES_SIGNAL_URL or <meta name="nes-signal-url"> to your Socket.IO server (e.g. https://jsnesroom.onrender.com).';

  function makeRoomCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = '';
    for (let i = 0; i < 6; i++) s += chars[(Math.random() * chars.length) | 0];
    return s;
  }

  // DataChannel binary framing (no base64): [type u8][payloadLen u32 LE][payload…]
  const DC_JSON = 0;       // payload = UTF-8 JSON (rom_meta, rom_done, game_start, rom_ready, hash, …)
  const DC_ROM_CHUNK = 1;  // payload = [chunkIndex u32 LE][raw bytes…]
  const DC_SYNC = 2;       // payload = [epoch u8][deflated host state snapshot]

  const _enc = new TextEncoder();
  const _dec = new TextDecoder();

  function dcSendJson(obj) {
    const body = _enc.encode(JSON.stringify(obj));
    const frame = new Uint8Array(5 + body.length);
    frame[0] = DC_JSON;
    new DataView(frame.buffer, frame.byteOffset, frame.byteLength).setUint32(1, body.length, true);
    frame.set(body, 5);
    dc.send(frame);
  }

  function dcSendRomChunk(index, u8) {
    const plen = 4 + u8.length;
    const frame = new Uint8Array(5 + plen);
    frame[0] = DC_ROM_CHUNK;
    const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    dv.setUint32(1, plen, true);
    dv.setUint32(5, index >>> 0, true);
    frame.set(u8, 9);
    dc.send(frame);
  }

  function dcSendSyncBlob(u8) {
    const frame = new Uint8Array(5 + u8.length);
    frame[0] = DC_SYNC;
    new DataView(frame.buffer, frame.byteOffset, frame.byteLength).setUint32(1, u8.length, true);
    frame.set(u8, 5);
    dc.send(frame);
  }

  function waitIceGatheringComplete(conn, timeoutMs = 25000) {
    return new Promise((resolve) => {
      if (conn.iceGatheringState === 'complete') return resolve();
      const t = setTimeout(() => {
        conn.removeEventListener('icegatheringstatechange', onState);
        logDebug('ICE gathering: proceeding after timeout (may have partial candidates).');
        resolve();
      }, timeoutMs);
      function onState() {
        if (conn.iceGatheringState === 'complete') {
          clearTimeout(t);
          conn.removeEventListener('icegatheringstatechange', onState);
          resolve();
        }
      }
      conn.addEventListener('icegatheringstatechange', onState);
    });
  }

  function teardownWebRTC() {
    const channels = [dc, inputDc];
    dc = inputDc = null;   // cleared first: onclose ignores channels that are no longer current
    for (const ch of channels) { try { if (ch) ch.close(); } catch (_) {} }
    try { if (pc) pc.close(); } catch (_) {}
    pc = null;
    localIceBuffer = [];
  }

  function teardownSocket() {
    if (socket) {
      try { socket.removeAllListeners(); socket.disconnect(); } catch (_) {}
      socket = null;
    }
  }

  // Audio
  let audioCtx = null, sound = null;

  // ROM
  let romBuffer = null, romChunks = {}, romTotalChunks = 0,
      romReceivedCount = 0, romSize = 0;
  let p2Joined = false;  // track whether P2 is already in the room

  // Canvas
  let canvas, ctx2d, imageData;
  const CHUNK_SIZE = 8192;

  // ── Screen helper ─────────────────────────────────────────────
  function showScreen(name) {
    document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
    document.getElementById('screen-' + name).classList.add('active');
    updateWakeLock();
  }
  function showWelcome() { cleanup(); showScreen('welcome'); }

  // ── Toast ─────────────────────────────────────────────────────
  function toast(msg, type) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.className = 'toast show' + (type ? ' ' + type : '');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('show'), 3000);
  }

  // ── P2P over RTCDataChannel (binary framing; raw bytes for ROM + sync) ──
  function send(msg) {
    if (!dc || dc.readyState !== 'open') return;
    if (msg.t === 'rom_chunk' && msg.d) {
      const u8 = msg.d instanceof Uint8Array ? msg.d : new Uint8Array(msg.d);
      dcSendRomChunk(msg.i, u8);
      return;
    }
    if (msg.t === 'sync' && msg.d) {
      const u8 = msg.d instanceof Uint8Array ? msg.d : new Uint8Array(msg.d);
      dcSendSyncBlob(u8);
      return;
    }
    dcSendJson(msg);
  }

  function onDcMessage(ev) {
    let buf;
    const d = ev.data;
    if (d instanceof ArrayBuffer) buf = new Uint8Array(d);
    else if (ArrayBuffer.isView(d)) buf = new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
    else {
      logDebug('Unexpected DataChannel payload type');
      return;
    }
    if (buf.length < 5) return;
    const type = buf[0];
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const plen = dv.getUint32(1, true);
    if (plen < 0 || 5 + plen > buf.length) {
      logDebug('Bad DC frame length');
      return;
    }
    const payload = buf.subarray(5, 5 + plen);
    try {
      if (type === DC_JSON) {
        const msg = JSON.parse(_dec.decode(payload));
        onData(msg);
      } else if (type === DC_ROM_CHUNK) {
        if (payload.length < 4) return;
        const idxDv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const i = idxDv.getUint32(0, true);
        onData({ t: 'rom_chunk', i, d: payload.subarray(4) });
      } else if (type === DC_SYNC) {
        onData({ t: 'sync', d: payload });
      } else {
        logDebug('Unknown DC frame type: ' + type);
      }
    } catch (e) {
      logNet('error', 'Failed to handle message from peer', e);
      toast('Error: ' + e.message, 'error');
    }
  }

  function onConnOpen() {
    logDebug('RTCDataChannel open.');
  }

  function monitorICE(peerConnection) {
    try {
      if (!peerConnection) return;
      logDebug('ICE monitoring started. Current state: ' + peerConnection.iceConnectionState);
      peerConnection.oniceconnectionstatechange = () => {
        const state = peerConnection.iceConnectionState;
        logDebug('ICE state → ' + state);
        logNet('log', 'ICE connection state', { state });
        if (state === 'connected' || state === 'completed') {
          logDebug('ICE connected — NAT traversal succeeded.');
        } else if (state === 'failed') {
          logDebug('ICE FAILED — peers may need TURN relay.');
          toast('P2P failed — try same Wi‑Fi or add TURN in ICE_SERVERS.', 'error');
        } else if (state === 'disconnected') {
          logDebug('ICE disconnected.');
          toast('Connection unstable…', 'error');
        }
      };
    } catch (e) { logDebug('ICE monitor error: ' + e.message); }
  }

  function attachDataChannel(channel) {
    dc = channel;
    dc.binaryType = 'arraybuffer';
    logNet('log', 'RTCDataChannel created/received', { label: channel.label, id: channel.id });
    dc.onopen = () => {
      onConnOpen();
      if (role === 'host') {
        p2Joined = true;
        if (romBuffer) {
          setHostStatus('✓ Player 2 connected! Sending ROM...');
          sendROM();
        } else {
          setHostStatus('✓ Player 2 connected! Now select a ROM to start.');
        }
        toast('Player 2 joined!', 'success');
      } else {
        setStatus(document.getElementById('join-status'), '✓ Connected! Waiting for host to send ROM...');
        toast('Connected to host!', 'success');
      }
    };
    dc.onmessage = onDcMessage;
    dc.onclose = () => { if (dc === channel) onConnClose(); };
    dc.onerror = () => { logDebug('RTCDataChannel error'); toast('Data channel error', 'error'); };
  }

  function attachInputChannel(channel) {
    inputDc = channel;
    inputDc.binaryType = 'arraybuffer';
    inputDc.onmessage = (ev) => {
      if (lockstep) lockstep.receive(new Uint8Array(ev.data), performance.now());
    };
  }

  function onSocketRelay(msg) {
    if (!msg || msg.t !== 'webrtc') return;
    logNet('log', 'relay webrtc', { phase: msg.phase, role });
    if (role === 'host' && msg.phase === 'answer') {
      applyHostAnswer(msg.payload).catch((e) => {
        logDebug('applyHostAnswer: ' + e.message);
        toast('Handshake failed (answer).', 'error');
      });
    } else if (role === 'p2' && msg.phase === 'offer') {
      applyGuestOffer(msg.payload).catch((e) => {
        logDebug('applyGuestOffer: ' + e.message);
        toast('Handshake failed (offer).', 'error');
      });
    }
  }

  async function startHostWebRTC() {
    teardownWebRTC();
    localIceBuffer = [];
    pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    monitorICE(pc);

    pc.onicecandidate = (ev) => {
      if (ev.candidate) localIceBuffer.push(ev.candidate.toJSON());
    };

    const ch = pc.createDataChannel('nes', { ordered: true });
    attachDataChannel(ch);
    // A late input packet is useless (the next one repeats it), so never retransmit or reorder.
    attachInputChannel(pc.createDataChannel('input', { ordered: false, maxRetransmits: 0 }));

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitIceGatheringComplete(pc);

    const payload = { sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp }, ice: localIceBuffer.slice() };
    socket.emit('relay', { code: roomCode, msg: { t: 'webrtc', phase: 'offer', payload } });
    logDebug('Sent WebRTC offer (SDP + ICE bundle).');
    logNet('log', 'Sent WebRTC offer', { roomCode, iceCount: localIceBuffer.length });
  }

  async function applyHostAnswer(payload) {
    if (!pc || !payload || !payload.sdp) return;
    await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
    for (const c of payload.ice || []) {
      await pc.addIceCandidate(c).catch(() => {});
    }
    logDebug('Applied guest answer + remote ICE.');
    logNet('log', 'Applied guest WebRTC answer', { iceAdded: (payload.ice && payload.ice.length) || 0 });
  }

  async function applyGuestOffer(payload) {
    teardownWebRTC();
    localIceBuffer = [];
    pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    monitorICE(pc);
    pc.onicecandidate = (ev) => {
      if (ev.candidate) localIceBuffer.push(ev.candidate.toJSON());
    };
    pc.ondatachannel = (ev) => {
      if (ev.channel.label === 'input') attachInputChannel(ev.channel);
      else attachDataChannel(ev.channel);
    };

    await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
    for (const c of payload.ice || []) {
      await pc.addIceCandidate(c).catch(() => {});
    }

    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitIceGatheringComplete(pc);

    const out = { sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp }, ice: localIceBuffer.slice() };
    socket.emit('relay', { code: roomCode, msg: { t: 'webrtc', phase: 'answer', payload: out } });
    logDebug('Sent WebRTC answer (SDP + ICE bundle).');
    logNet('log', 'Sent WebRTC answer', { roomCode, iceCount: localIceBuffer.length });
  }

  function onConnClose() {
    logDebug('RTCDataChannel closed.');
    logNet('warn', 'RTCDataChannel closed', { role });
    dc = null;
    if (role === 'host') {
      toast('Player 2 disconnected. Waiting for new player...', 'error');
      p2Joined = false;
      teardownWebRTC();
      stopLoop();
      showScreen('host');
      setHostStatus('Player 2 left. Room is still open: ' + roomCode);
      document.getElementById('host-progress').classList.add('hidden');
    } else {
      toast('Connection closed.', 'error');
      teardownWebRTC();
      teardownSocket();
      showWelcome();
    }
  }

  // ── 1 PLAYER ──────────────────────────────────────────────────
  function showSolo() {
    role = 'solo'; myPlayer = 1;
    showScreen('solo');
  }

  function startSolo() {
    try {
      initAndPlay();
    } catch (e) {
      logNet('error', 'Could not start game', e);
      setRomStatus('✖ Could not start: ' + e.message, true);
      return;
    }
    lockstep = new SoloSession({ readInput, runFrame });
  }

  function showMulti() { showScreen('multi'); }

  // ── HOST ──────────────────────────────────────────────────────
  function startHost() {
    role = 'host'; myPlayer = 1;
    roomCode = makeRoomCode();
    showScreen('host');
    document.getElementById('room-code').textContent = roomCode;
    document.getElementById('btn-copy').disabled = false;
    document.getElementById('btn-invite').disabled = false;
    setHostStatus('Connecting to room server...');
    p2Joined = false;

    teardownWebRTC();
    teardownSocket();

    if (typeof io !== 'function') {
      setHostStatus('Socket.IO client missing. Check index.html script tag.', true);
      toast('Missing socket.io client', 'error');
      logNet('error', 'Socket.IO global `io` is missing — check index.html script tag.');
      return;
    }

    const signalUrl = getSignalUrl();
    if (!signalUrl) {
      setHostStatus(NO_SIGNAL_MSG, true);
      toast('Signaling URL not configured', 'error');
      logNet('error', 'getSignalUrl() returned null — not localhost and no NES_SIGNAL_URL / meta nes-signal-url.', {
        hint: 'Deploy signaling-server (Railway/Render/Fly) and set window.NES_SIGNAL_URL to that https URL.',
        page: typeof location !== 'undefined' ? location.href : '(unknown)',
      });
      return;
    }
    warnIfInsecureSignalOnHttpsPage(signalUrl);
    logNet('log', 'Host: connecting Socket.IO', { signalUrl, roomCodePreview: roomCode });

    socket = io(signalUrl, { transports: ['websocket', 'polling'], reconnection: false });

    socket.on('connect', () => {
      logNet('log', 'socket connect', { id: socket.id, signalUrl });
      socket.emit('host', roomCode);
    });
    socket.on('disconnect', (reason) => {
      logNet('warn', 'socket disconnect', { reason, wasHost: role === 'host' });
    });
    if (socket.io && socket.io.engine) {
      socket.io.engine.on('upgrade', (transport) => {
        logNet('log', 'socket transport upgrade', { transport: transport.name });
      });
    }

    socket.on('relay', onSocketRelay);
    socket.on('peer_joined', () => {
      if (p2Joined) return;
      logNet('log', 'peer_joined — starting WebRTC as host');
      setHostStatus('Player 2 found — establishing P2P link...');
      startHostWebRTC().catch((e) => {
        logDebug('startHostWebRTC: ' + e.message);
        logNet('error', 'startHostWebRTC failed', e);
        toast('Could not start WebRTC: ' + e.message, 'error');
      });
    });
    socket.on('peer_left', (info) => {
      logNet('warn', 'peer_left', info);
      if (info && info.role === 'p2') {
        teardownWebRTC();
        p2Joined = false;
        stopLoop();
        showScreen('host');
        setHostStatus('Player 2 left. Room is still open: ' + roomCode);
        document.getElementById('host-progress').classList.add('hidden');
        toast('Player 2 left.', 'error');
      }
    });

    socket.on('host_ok', (code) => {
      roomCode = code;
      document.getElementById('room-code').textContent = code;
      setHostStatus('Share the code with Player 2 — then load your ROM.');
      logDebug('host_ok: ' + code);
      logNet('log', 'host_ok', { code, signalUrl });
    });
    socket.on('connect_error', (err) => {
      const msg = err && err.message ? err.message : String(err);
      logDebug('socket connect_error: ' + msg);
      logNet('error', 'socket connect_error', { message: msg, signalUrl, err });
      setHostStatus('Cannot reach signaling server: ' + signalUrl + ' — ' + msg, true);
      toast('Signaling server offline or blocked', 'error');
    });
  }

  function copyRoomCode() {
    const code = document.getElementById('room-code').textContent.trim();
    navigator.clipboard.writeText(code)
      .then(() => toast('Room code copied!', 'success'))
      .catch(() => toast('Copy failed — please copy manually.', 'error'));
  }

  /** Opens the phone's share sheet with a link that fills in the room code; copies the link elsewhere. */
  async function inviteFriend() {
    const url = `${location.origin}${location.pathname}?room=${encodeURIComponent(roomCode)}`;
    if (navigator.share && document.body.classList.contains('touch')) {
      try { await navigator.share({ title: 'NES Room', text: `Join my NES game! Room code: ${roomCode}`, url }); return; }
      catch (e) { if (e.name === 'AbortError') return; }   // closed the share sheet
    }
    try { await navigator.clipboard.writeText(url); toast('Invite link copied!', 'success'); }
    catch (_) { toast('Copy failed. Share the room code instead', 'error'); }
  }

  /** Opened from an invite link: go straight to the join screen. CONNECT stays a tap, which also enables sound. */
  function openInvite() {
    const code = new URLSearchParams(location.search).get('room');
    if (!code) return;
    history.replaceState(null, '', location.pathname);
    showJoin();
    document.getElementById('join-input').value = code.toUpperCase().slice(0, 20);
    const statusEl = document.getElementById('join-status');
    setStatus(statusEl, 'You\'re invited! Tap CONNECT to join.');
    statusEl.classList.remove('hidden');
  }

  // The browser stores the last folder used with this picker id, separately from other uploads.
  // Phones, Firefox and Safari keep the normal file input, where the folder is up to them.
  const canUseRomPicker = !!window.showOpenFilePicker && !window.matchMedia('(pointer: coarse)').matches;
  async function pickRom(ev) {
    if (!canUseRomPicker || ev.target.matches('input')) return;   // a label click also clicks its input
    ev.preventDefault();
    const input = ev.currentTarget.querySelector('input');
    const pickedFor = role;
    let file;
    try {
      const [handle] = await window.showOpenFilePicker({ id: 'nes-roms' });
      file = await handle.getFile();
    } catch (e) {
      if (e.name === 'AbortError') return;   // cancelled
      logNet('warn', 'ROM picker failed, using the normal file input', e);
      input.click();
      return;
    }
    if (role === pickedFor) loadRomFile(file);
  }

  function onRomSelected(ev) {
    const file = ev.target.files[0];
    if (file) loadRomFile(file);
    ev.target.value = '';   // so the same file can be picked again
  }

  function loadRomFile(file) {
    const reader = new FileReader();
    reader.onload = e => {
      // Checked here because phone file pickers can't filter by ".nes", and so that a ROM
      // the emulator can't run is reported now instead of after sending it to Player 2.
      const problem = romProblem(e.target.result);
      if (problem) {
        logNet('error', 'ROM rejected', { file: file.name, problem });
        setRomStatus('✖ ' + file.name + ': ' + problem, true);
        toast(problem, 'error');
        return;
      }
      document.getElementById(role === 'solo' ? 'solo-rom-label' : 'rom-label-text').textContent = '✓ ' + file.name;
      romBuffer = e.target.result;
      nes = null;   // a newly picked ROM always starts a new game
      if (role === 'solo') {
        startSolo();
      } else if (p2Joined) {
        // P2 is already waiting — send ROM right away
        setHostStatus('Sending ROM to Player 2...');
        sendROM();
      } else {
        setHostStatus('ROM loaded. Waiting for Player 2 to join...');
      }
    };
    reader.readAsArrayBuffer(file);
  }

  /** Returns why this ROM can't be played, or null if it loads fine. */
  function romProblem(buffer) {
    const bytes = new Uint8Array(buffer);
    if (_dec.decode(bytes.subarray(0, 4)) !== 'NES\x1a') return 'Not a .nes ROM (unzip it first?)';
    try {
      new jsnes.NES({}).loadROM(bytes);
      return null;
    } catch (e) {
      const mapper = /Unsupported mapper: (\d+)/.exec(e.message);
      return mapper ? `This cartridge type (mapper ${mapper[1]}) is not supported yet` : 'Could not load ROM: ' + e.message;
    }
  }

  function setStatus(el, msg, isError = false) {
    el.textContent = msg;
    el.classList.toggle('error', isError);
  }

  function setRomStatus(msg, isError) {
    setStatus(document.getElementById(role === 'solo' ? 'solo-status' : 'host-status'), msg, isError);
  }

  function setHostStatus(msg, isError) {
    setStatus(document.getElementById('host-status'), msg, isError);
  }

  // ── P2 JOIN ───────────────────────────────────────────────────
  function showJoin() { showScreen('join'); }

  function joinGame() {
    const raw = document.getElementById('join-input').value.trim().toUpperCase();
    if (!raw) { toast('Enter the room code!', 'error'); return; }

    role = 'p2'; myPlayer = 2; roomCode = raw;

    const statusEl = document.getElementById('join-status');
    setStatus(statusEl, 'Connecting to room server...');
    statusEl.classList.remove('hidden');
    document.getElementById('btn-join-go').disabled = true;

    teardownWebRTC();
    teardownSocket();

    if (typeof io !== 'function') {
      setStatus(statusEl, 'Socket.IO client missing.', true);
      document.getElementById('btn-join-go').disabled = false;
      toast('Missing socket.io client', 'error');
      logNet('error', 'Socket.IO global `io` is missing.');
      return;
    }

    const signalUrl = getSignalUrl();
    if (!signalUrl) {
      setStatus(statusEl, NO_SIGNAL_MSG, true);
      document.getElementById('btn-join-go').disabled = false;
      toast('Signaling URL not configured', 'error');
      logNet('error', 'getSignalUrl() returned null — set NES_SIGNAL_URL or meta nes-signal-url.', { page: location.href });
      return;
    }
    warnIfInsecureSignalOnHttpsPage(signalUrl);
    logNet('log', 'Guest: connecting Socket.IO', { signalUrl, roomCode });

    socket = io(signalUrl, { transports: ['websocket', 'polling'], reconnection: false });

    socket.on('connect', () => {
      logNet('log', 'socket connect', { id: socket.id, signalUrl });
      socket.emit('join', roomCode);
    });
    socket.on('disconnect', (reason) => {
      logNet('warn', 'socket disconnect', { reason, wasGuest: role === 'p2' });
    });
    if (socket.io && socket.io.engine) {
      socket.io.engine.on('upgrade', (transport) => {
        logNet('log', 'socket transport upgrade', { transport: transport.name });
      });
    }

    socket.on('relay', onSocketRelay);
    socket.on('join_ok', () => {
      setStatus(statusEl, 'In room — waiting for host P2P handshake...');
      logDebug('join_ok');
      logNet('log', 'join_ok', { roomCode, signalUrl });
    });
    socket.on('join_err', (err) => {
      const text = typeof err === 'string' ? err : 'Could not join room.';
      setStatus(statusEl, text, true);
      document.getElementById('btn-join-go').disabled = false;
      toast(text, 'error');
      logNet('error', 'join_err', { err, roomCode, signalUrl });
      teardownSocket();
    });
    socket.on('peer_left', (info) => {
      logNet('warn', 'peer_left', info);
      if (info && info.role === 'host') {
        toast('Host left the game.', 'error');
        teardownWebRTC();
        teardownSocket();
        showWelcome();
      }
    });

    socket.on('connect_error', (err) => {
      const msg = err && err.message ? err.message : String(err);
      setStatus(statusEl, 'Cannot reach signaling: ' + signalUrl + ' — ' + msg, true);
      document.getElementById('btn-join-go').disabled = false;
      toast('Signaling server offline or blocked', 'error');
      logDebug('socket connect_error: ' + msg);
      logNet('error', 'socket connect_error (guest)', { message: msg, signalUrl, err });
    });
  }

  // ── Data handler ──────────────────────────────────────────────
  function onData(msg) {
    switch (msg.t) {
      case 'rom_meta':
        romTotalChunks = msg.total; romSize = msg.size;
        romChunks = {}; romReceivedCount = 0;
        setJoinProgress(0, 'Receiving ROM 0%');
        break;

      case 'rom_chunk':
        romChunks[msg.i] = msg.d;
        romReceivedCount++;
        const pct = (romReceivedCount / romTotalChunks * 100) | 0;
        setJoinProgress(romReceivedCount / romTotalChunks, 'Receiving ROM ' + pct + '%');
        break;

      case 'rom_done':
        assembleAndStart();
        break;

      case 'game_start':
        initAndPlay();
        break;

      case 'hash':
        if (role === 'host' && lockstep && msg.e === lockstep.epoch) {
          peerHashes.set(msg.f, msg.h);
          checkHash(msg.f);
        }
        break;

      case 'game_error':
        toast('Other player could not start the game: ' + msg.error, 'error');
        if (role === 'p2') setJoinProgress(1, '✖ Host could not start the game. Waiting for another ROM...');
        if (role === 'host') setHostStatus('✖ Player 2 could not start the game: ' + msg.error, true);
        break;

      case 'reset_request':
        if (role === 'host') restartGame(2);
        break;

      case 'game_reset':
        toast(msg.by === myPlayer ? 'Game reset' : 'Player ' + msg.by + ' reset the game', 'success');
        break;

      case 'rom_ready':
        // P2 confirmed ROM is assembled — start both players now
        if (role === 'host') {
          send({ t: 'game_start' });
          initAndPlay();
          if (nes) sendSnapshot();
        }
        break;

      case 'sync':
        if (role === 'p2' && nes) {
          try {
            applySnapshot(msg.d[0], msg.d.subarray(1));
          } catch (e) {
            logNet('error', 'Could not apply host snapshot', e);
            toast('Sync failed: ' + e.message, 'error');
          }
        }
        break;
    }
  }

  // ── Reset ─────────────────────────────────────────────────────
  function resetGame() {
    document.activeElement.blur();   // or the space bar would press the button again
    if (!nes || !pressedTwice('reset', 'Press reset again to restart the game')) return;
    if (role === 'p2') send({ t: 'reset_request' });   // only the host may start a new session
    else restartGame(1);
  }

  /** Starts the ROM from power-on. Online, the new snapshot moves both players to it together. */
  function restartGame(by) {
    if (!nes || (role === 'host' && (!dc || dc.readyState !== 'open'))) return;
    initNES();
    if (role === 'solo') {
      if (sound) sound.clear();
      lockstep = new SoloSession({ readInput, runFrame });
      startLoop();
    } else {
      sendSnapshot();
      send({ t: 'game_reset', by });
    }
    toast(by === myPlayer ? 'Game reset' : 'Player ' + by + ' reset the game', 'success');
  }

  // ── Lockstep session ──────────────────────────────────────────
  // A snapshot is the common starting point: both sides load the same bytes and count from frame 0.
  // Sent when the game starts or is reset, when a player rejoins, and if the RAM hashes ever disagree.
  function sendSnapshot() {
    syncEpoch = (syncEpoch + 1) & 255;
    const state = compressState(nes.toJSON());
    const blob = new Uint8Array(1 + state.length);
    blob[0] = syncEpoch;
    blob.set(state, 1);
    send({ t: 'sync', d: blob });
    applySnapshot(syncEpoch, state);   // the host reloads it too, so both start bit-identical
  }

  function applySnapshot(epoch, state) {
    nes.fromJSON(decompressState(state));
    if (sound) sound.clear();
    myHashes.clear(); peerHashes.clear();
    lockstep = new Lockstep({
      player: myPlayer,
      epoch,
      previous: lockstep,
      send: (pkt) => {
        if (inputDc && inputDc.readyState === 'open') { try { inputDc.send(pkt); } catch (_) {} }
      },
      readInput,
      runFrame,
    });
    startLoop();   // already running, unless the game had crashed
    logNet('log', 'Lockstep started', { epoch, bytes: state.length });
  }

  function updateInput() { input.set(heldBtns | padBtns | touchBtns); }
  function readInput() { return input.next(); }

  const HASH_EVERY = 60;
  function runFrame(frame, p1, p2) {
    if (role !== 'solo' && frame % HASH_EVERY === 0) reportHash(frame);
    for (let b = 0; b < 8; b++) {
      if (p1 >> b & 1) nes.buttonDown(1, b); else nes.buttonUp(1, b);
      if (p2 >> b & 1) nes.buttonDown(2, b); else nes.buttonUp(2, b);
    }
    nes.frame();
  }

  /** FNV-1a over CPU RAM and cartridge RAM. */
  function hashRam() {
    const mem = nes.cpu.mem;
    let h = 0x811c9dc5;
    for (let i = 0; i < 0x800; i++) h = Math.imul(h ^ mem[i], 0x01000193);
    for (let i = 0x6000; i < 0x8000; i++) h = Math.imul(h ^ mem[i], 0x01000193);
    return h >>> 0;
  }

  function reportHash(frame) {
    const h = hashRam();
    if (role === 'host') { myHashes.set(frame, h); checkHash(frame); }
    else send({ t: 'hash', e: lockstep.epoch, f: frame, h });
  }

  let resyncTimer = null;
  function checkHash(frame) {
    if (!myHashes.has(frame) || !peerHashes.has(frame)) return;
    const same = myHashes.get(frame) === peerHashes.get(frame);
    myHashes.delete(frame); peerHashes.delete(frame);
    if (same || resyncTimer) return;
    logNet('error', 'DESYNC detected — resyncing from host', { frame });
    // Deferred: we may be in the middle of running a frame.
    resyncTimer = setTimeout(() => {
      resyncTimer = null;
      if (nes && lockstep) sendSnapshot();
    }, 0);
  }

  // ── Compression helpers ───────────────────────────────────────
  function compressState(stateObj) {
    const bytes = fflate.strToU8(JSON.stringify(stateObj));
    return fflate.deflateSync(bytes); // Uint8Array → DC_SYNC binary frame in send()
  }
  function decompressState(compressedData) {
    const bytes = new Uint8Array(compressedData);
    const decompressed = fflate.inflateSync(bytes);
    return JSON.parse(fflate.strFromU8(decompressed));
  }

  // ── ROM transfer ──────────────────────────────────────────────
  let romSendId = 0;
  function sendROM() {
    const sendId = ++romSendId;   // picking another ROM mid-transfer cancels this one
    const bytes = new Uint8Array(romBuffer);
    const total = Math.ceil(bytes.length / CHUNK_SIZE);
    send({ t: 'rom_meta', total, size: bytes.length });
    setHostProgress(0, 'Sending ROM to Player 2...');
    document.getElementById('host-progress').classList.remove('hidden');
    setHostStatus('Transferring ROM...');

    let i = 0;
    function next() {
      if (sendId !== romSendId || !dc || dc.readyState !== 'open') return;
      if (i >= total) {
        send({ t: 'rom_done' });
        setHostProgress(1, '✓ ROM sent! Waiting for Player 2 to load...');
        return;
      }
      const slice = bytes.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE); // raw binary, no base64
      send({ t: 'rom_chunk', i, d: slice });
      setHostProgress(i / total, 'Sending ROM ' + ((i / total * 100) | 0) + '%');
      i++;
      setTimeout(next, 0);
    }
    next();
  }

  function assembleAndStart() {
    const bytes = new Uint8Array(romSize);
    let offset = 0;
    for (let i = 0; i < romTotalChunks; i++) {
      const chunk = new Uint8Array(romChunks[i]); // already raw binary
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    romBuffer = bytes.buffer;
    nes = null;
    setJoinProgress(1, '✓ ROM received! Starting game...');
    // Tell host we're ready
    send({ t: 'rom_ready' });
  }

  // ── Start emulation ───────────────────────────────────────────
  function initAndPlay() {
    const resumed = !!nes;
    if (!nes) {
      initCanvas();
      if (!audioCtx) initAudio();
      try {
        initNES();
      } catch (e) {
        nes = null;
        send({ t: 'game_error', error: e.message });   // don't leave the other player waiting
        throw e;
      }
    }
    startLoop();   // idles until a snapshot starts the lockstep session
    document.body.classList.toggle('solo', role === 'solo');
    showScreen('game');

    const msg = role === 'solo' ? 'Game started!' : role === 'host' 
      ? (resumed ? 'Game resumed! You are P1.' : 'Game started! You are P1.')
      : 'Game started! You are P2.';
    toast(nes.mmap.hint || msg, 'success');
  }

  function initCanvas() {
    canvas    = document.getElementById('nes-canvas');
    ctx2d     = canvas.getContext('2d');
    imageData = ctx2d.createImageData(256, 240);
    buf32 = null;
  }

  function initAudio() {
    try {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      // Smaller = less delay. Phones need more slack to avoid crackling.
      const bufSize   = document.body.classList.contains('touch') ? 2048 : 1024;
      const processor = audioCtx.createScriptProcessor(bufSize, 0, 2);
      sound = new SoundBuffer(audioCtx.sampleRate, bufSize);
      processor.onaudioprocess = e => sound.pull(e.outputBuffer.getChannelData(0), e.outputBuffer.getChannelData(1));
      processor.connect(audioCtx.destination);
    } catch(e) { console.warn('Audio init failed:', e); }
  }

  function initNES() {
    nes = new jsnes.NES({
      onFrame(fb)          { renderFrame(fb); },
      onAudioSample(l, r)  { if (sound) sound.push(l, r); }
    });
    const bytes = new Uint8Array(romBuffer);
    let romStr = '';
    for (let i = 0; i < bytes.length; i++) romStr += String.fromCharCode(bytes[i]);
    nes.loadROM(romStr);
    document.getElementById('game-title').textContent = 'NES ROOM';
    setupKeys();
  }

  let buf32 = null;
  function renderFrame(frameBuffer) {
    if (!buf32) buf32 = new Uint32Array(imageData.data.buffer);
    for (let i = 0; i < 256 * 240; i++) {
      const c = frameBuffer[i];
      buf32[i] = 0xff000000 | c;   // jsnes pixels are already in canvas (little-endian RGBA) order
    }
    ctx2d.putImageData(imageData, 0, 0);
  }

  // Browsers stop requestAnimationFrame in hidden tabs, which would freeze the other player too.
  // Worker timers keep running, so they drive the game while this tab is hidden.
  let hiddenTicker = null;
  function updateHiddenTicker() {
    const wanted = rafId !== null && document.hidden && role !== 'solo';   // a solo game just pauses
    if (wanted && !hiddenTicker) {
      const url = URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 8)'], { type: 'text/javascript' }));
      hiddenTicker = new Worker(url);
      URL.revokeObjectURL(url);
      hiddenTicker.onmessage = gameTick;
    } else if (!wanted && hiddenTicker) {
      hiddenTicker.terminate();
      hiddenTicker = null;
    }
  }
  document.addEventListener('visibilitychange', updateHiddenTicker);

  function startLoop() {
    if (rafId !== null) return;
    const loop = () => { rafId = requestAnimationFrame(loop); gameTick(); };
    rafId = requestAnimationFrame(loop);
    padTimer = setInterval(pollGamepads, 4);   // pads have no events: look more often than once per frame
    updateHiddenTicker();
  }

  function stopLoop() {
    if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; clearInterval(padTimer); }
    if (resyncTimer) { clearTimeout(resyncTimer); resyncTimer = null; }
    lockstep = null;
    closeControls();
    updateHiddenTicker();
    releaseKeys();
    showWaiting(false);
  }

  let lastStatsAt = 0;
  function gameTick() {
    pollGamepads();
    if (!nes || !lockstep || (ctl.open && role === 'solo')) return;
    const now = performance.now();
    try {
      lockstep.tick(now);
    } catch (e) {
      logNet('error', 'Emulator crashed', e);
      toast('Game crashed: ' + e.message, 'error');
      stopLoop();
      return;
    }
    showWaiting(lockstep.stalledFor(now) > 500);
    if (role !== 'solo' && now - lastStatsAt > 1000) {
      lastStatsAt = now;
      logDebug(`frame ${lockstep.frame} | delay ${lockstep.delay}f | rtt ${lockstep.rtt === null ? '?' : lockstep.rtt.toFixed(0)}ms | ahead ${lockstep.ahead.toFixed(1)} | stalls ${lockstep.stalls}`);
    }
  }

  function showWaiting(on) {
    document.getElementById('net-wait').classList.toggle('hidden', !on);
  }

  function releaseKeys() { heldBtns = 0; keysDown.clear(); padBtns = 0; touchControls.release(); updateInput(); }

  function setupKeys() {
    if (keysSetup) return;  // only register once
    keysSetup = true;

    // keyup never arrives if the window loses focus while a key is down
    window.addEventListener('blur', releaseKeys);

    document.addEventListener('keydown', e => {
      if (ctl.open || !nes || !document.getElementById('screen-game').classList.contains('active')) return;
      const btn = keys.indexOf(keyOf(e));
      if (btn < 0) return;
      e.preventDefault();
      if (e.repeat) return;
      keysDown.set(e.code || keyOf(e), btn);
      updateHeldKeys();         // only recorded here; the game loop takes it from the queue
    });

    document.addEventListener('keyup', e => {
      if (!keysDown.delete(e.code || keyOf(e))) return;
      e.preventDefault();
      updateHeldKeys();
    });
  }

  // By physical key: with Shift held, "1" goes down as "1" but may come up as "!".
  const keysDown = new Map();
  function updateHeldKeys() {
    heldBtns = 0;
    for (const btn of keysDown.values()) heldBtns |= 1 << btn;
    updateInput();
  }

  // ── Progress helpers ──────────────────────────────────────────
  function setHostProgress(pct, label) {
    document.getElementById('host-progress').classList.remove('hidden');
    document.getElementById('host-progress-fill').style.width = (pct * 100).toFixed(0) + '%';
    document.getElementById('host-progress-label').textContent = label;
  }
  function setJoinProgress(pct, label) {
    document.getElementById('join-progress').classList.remove('hidden');
    document.getElementById('join-progress-fill').style.width = (pct * 100).toFixed(0) + '%';
    document.getElementById('join-progress-label').textContent = label;
    document.getElementById('join-status').classList.add('hidden');   // the progress label says it already
  }

  // ── Cleanup ───────────────────────────────────────────────────
  function cleanup() {
    stopLoop();
    if (nes)      { nes = null; }
    if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; sound = null; }
    teardownWebRTC();
    teardownSocket();
    _cachedSignalUrl = undefined;
    if (sound) sound.clear();
    romBuffer = null; romChunks = {};
    romTotalChunks = 0; romReceivedCount = 0;
    role = null; roomCode = null; p2Joined = false;
    buf32 = null;  // reset so new imageData gets a fresh view
    document.getElementById('room-code').innerHTML = '<span class="blink">CONNECTING...</span>';
    document.getElementById('btn-copy').disabled = true;
    document.getElementById('btn-invite').disabled = true;
    setStatus(document.getElementById('host-status'), 'Getting your room code...');
    document.getElementById('host-progress').classList.add('hidden');
    document.getElementById('rom-label-text').textContent = '📁 SELECT ROM FILE (.nes)';
    document.getElementById('rom-input').value = '';
    document.getElementById('solo-rom-label').textContent = '📁 SELECT ROM FILE (.nes)';
    document.getElementById('solo-rom-input').value = '';
    setStatus(document.getElementById('solo-status'), 'Pick a ROM to start playing.');
    document.getElementById('join-status').classList.add('hidden');
    document.getElementById('join-progress').classList.add('hidden');
    document.getElementById('join-input').value = '';
    document.getElementById('btn-join-go').disabled = false;
  }

  logNet('log', 'App ready', {
    page: typeof location !== 'undefined' ? location.href : '',
    signalingUrl: getSignalUrl() || '(not set for this host — set NES_SIGNAL_URL or meta nes-signal-url)',
  });

  drawControls();   // shows saved keys in the guide under the game
  openInvite();

  return { inviteFriend, showSolo, showMulti, startHost, showJoin, joinGame, copyRoomCode, pickRom, onRomSelected, resetGame, showWelcome, openControls, closeControls, showControlsTab, changeAllControls, skipControl, cancelControl, resetControls, toggleFullscreen, closeFullscreenHelp, quitGame, disconnect: showWelcome };

})();
