// Preload for the project preview BrowserView. Runs in the project page before
// its own scripts (also for a cross-origin Vite dev server), so the project can
// call window.mountLoomWeave(...) and LoomWeave can read/nudge live objects.
//
// IMPORTANT: contextIsolation copies every value that crosses the bridge into
// a plain object (prototypes are stripped). A Three.js Mesh passed through
// exposeInMainWorld would arrive as a lifeless {position:{x,y,z}} copy, so the
// live handle must never leave the MAIN world. mountLoomWeave and every
// reader/writer below are therefore DEFINED in the main world through
// contextBridge.executeInMainWorld; only plain data crosses back to the
// isolated world (for IPC) or to the editor (through 'preview:exec').
//
// Communication is with the MAIN process (ipcRenderer), which relays to the
// editor window: a BrowserView has no embedder frame, so sendToHost and
// parent.postMessage are not available.
const { contextBridge, ipcRenderer } = require('electron');

function post(type, detail) {
  try { ipcRenderer.send('lw:msg', type, detail == null ? null : detail); } catch { /* main gone */ }
}

// Define the main-world API once. Everything inside `main` runs in the page's
// own world, so `h` is the project's real object graph with live prototypes.
contextBridge.executeInMainWorld({
  func: () => {
    // Plain-data copy: anything that crosses back to the isolated world must be
    // JSON-able (prototypes are stripped by the bridge anyway).
    const plain = (v) => {
      if (v == null || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string') return v;
      try { return JSON.parse(JSON.stringify(v)); } catch { return String(v); }
    };
    const inferType = (v) => typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'bool' : (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v)) ? 'color' : (v != null && typeof v === 'object') ? 'json' : 'text';

    // ---- freeze (Pause) ---------------------------------------------------------
    // Freeze the game WITHOUT tearing down the page. Everything that can drive
    // game logic while paused is gated here, in the page's MAIN world (an
    // isolated-world listener cannot stop the page's own listeners):
    //   - rAF callbacks are queued, timers (setTimeout/setInterval/rIC) are
    //     parked, WAAPI/CSS animations pause, media/audio suspend
    //   - ALL input events (pointer/mouse/keyboard/touch/wheel/click/...) are
    //     swallowed at window capture before the page sees them; pointer/wheel
    //     copies are relayed to the editor over postMessage so UI picking in
    //     the paused preview still works
    //   - pointer-lock release caused by freezing is hidden from the page;
    //     unfreezing re-locks the same element so the game resumes in place
    const origRAF = window.requestAnimationFrame.bind(window);
    const origCAF = window.cancelAnimationFrame.bind(window);
    const origSetInterval = window.setInterval.bind(window);
    const origSetTimeout = window.setTimeout.bind(window);
    const origClearTimeout = window.clearTimeout.bind(window);
    const origRIC = typeof window.requestIdleCallback === 'function' ? window.requestIdleCallback.bind(window) : null;
    const origCIC = typeof window.cancelIdleCallback === 'function' ? window.cancelIdleCallback.bind(window) : null;
    let frozen = false;
    let rafSeq = 1;
    let timerSeq = 1;
    let idleSeq = 1;
    const frozenRaf = new Map();     // ourId -> callback while frozen
    const activeRaf = new Map();     // ourId -> native rAF id while running
    const frozenTimers = new Map();  // ourId -> { fn, args, delay } parked while frozen
    const activeTimers = new Map();  // ourId -> native timeout id while running
    const frozenIdle = new Map();    // ourId -> { cb, opts }
    const activeIdle = new Map();    // ourId -> native idle id
    const pausedAnims = [];          // WAAPI animations paused by freeze
    const pausedMedia = [];          // playing <audio>/<video> paused by freeze
    const pausedAudioCtx = new Set();
    const audioCtxs = new Set();     // every AudioContext the page created
    let lockTarget = null;           // element that held pointer lock at freeze
    // Track WebAudio contexts so freeze can suspend them.
    for (const key of ['AudioContext', 'webkitAudioContext']) {
      const Orig = window[key];
      if (typeof Orig !== 'function') continue;
      const Wrapped = function (...args) {
        const ctx = new Orig(...args);
        try { audioCtxs.add(ctx); } catch { /* ignore */ }
        return ctx;
      };
      Wrapped.prototype = Orig.prototype;
      try { Object.setPrototypeOf(Wrapped, Orig); } catch { /* ignore */ }
      try { window[key] = Wrapped; } catch { /* ignore */ }
    }
    window.requestAnimationFrame = (cb) => {
      const id = rafSeq++;
      if (frozen) { frozenRaf.set(id, cb); return id; }
      activeRaf.set(id, origRAF((t) => { activeRaf.delete(id); if (typeof cb === 'function') cb(t); }));
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      frozenRaf.delete(id);
      if (activeRaf.has(id)) { origCAF(activeRaf.get(id)); activeRaf.delete(id); }
    };
    window.setInterval = (fn, delay, ...rest) => origSetInterval(() => { if (!frozen && typeof fn === 'function') fn(...rest); }, delay);
    window.setTimeout = (fn, delay, ...args) => {
      const id = timerSeq++;
      if (frozen) { frozenTimers.set(id, { fn, args, delay: Math.max(0, Number(delay) || 0) }); return id; }
      const nid = origSetTimeout(() => {
        activeTimers.delete(id);
        if (typeof fn === 'function') { try { fn(...args); } catch (e) { origSetTimeout(() => { throw e; }, 0); } }
      }, delay);
      activeTimers.set(id, nid);
      return id;
    };
    window.clearTimeout = (id) => {
      if (frozenTimers.delete(id)) return;
      const nid = activeTimers.get(id);
      if (nid !== undefined) { activeTimers.delete(id); origClearTimeout(nid); }
      else origClearTimeout(id);
    };
    if (origRIC) {
      window.requestIdleCallback = (cb, opts) => {
        const id = idleSeq++;
        if (frozen) { frozenIdle.set(id, { cb, opts }); return id; }
        const nid = origRIC((d) => { activeIdle.delete(id); if (typeof cb === 'function') cb(d); }, opts);
        activeIdle.set(id, nid);
        return id;
      };
      window.cancelIdleCallback = (id) => {
        if (frozenIdle.delete(id)) return;
        const nid = activeIdle.get(id);
        if (nid !== undefined) { activeIdle.delete(id); origCIC(nid); }
        else if (origCIC) origCIC(id);
      };
    }

    // Main-world input guard: stops the page from seeing any input while
    // frozen, and forwards pointer/wheel to the editor for paused UI picking.
    const RELAY_EVENTS = new Set(['pointerdown', 'pointermove', 'pointerup', 'wheel', 'contextmenu']);
    const PREVENT_EVENTS = new Set(['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'mousedown', 'mouseup', 'mousemove', 'click', 'dblclick', 'contextmenu', 'wheel', 'touchstart', 'touchmove', 'touchend', 'touchcancel', 'keydown', 'keyup', 'keypress', 'beforeinput', 'input', 'paste', 'cut', 'drop', 'dragstart', 'drag']);
    const GUARD_EVENTS = ['pointerdown', 'pointerup', 'pointermove', 'pointercancel', 'pointerrawupdate', 'mousedown', 'mouseup', 'mousemove', 'click', 'dblclick', 'auxclick', 'contextmenu', 'wheel', 'touchstart', 'touchmove', 'touchend', 'touchcancel', 'keydown', 'keyup', 'keypress', 'beforeinput', 'input', 'paste', 'cut', 'copy', 'drop', 'dragstart', 'drag', 'dragend', 'dragenter', 'dragover', 'dragleave', 'pointerlockchange', 'pointerlockerror'];
    for (const t of GUARD_EVENTS) {
      window.addEventListener(t, (e) => {
        // Pause shortcut in the page's own world, so it also works for
        // synthetic/keyboard events that bypass Electron's before-input-event.
        // It never leaks to the game even while running.
        if (t === 'keydown' && e.code === 'F6' && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.stopImmediatePropagation();
          if (e.cancelable) e.preventDefault();
          try { window.postMessage({ __lwShortcut: 'togglePause' }, '*'); } catch { /* ignore */ }
          return;
        }
        if (!frozen) return;
        if (RELAY_EVENTS.has(t)) {
          const d = {
            type: t, button: e.button, buttons: e.buttons, shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey,
            x: e.clientX, y: e.clientY, w: innerWidth, h: innerHeight, pointerId: e.pointerId
          };
          if (t === 'wheel') { d.deltaY = e.deltaY; d.deltaX = e.deltaX; }
          try { window.postMessage({ __lwRelay: d }, '*'); } catch { /* no relay */ }
        }
        e.stopImmediatePropagation();
        if (PREVENT_EVENTS.has(t) && e.cancelable) { try { e.preventDefault(); } catch { /* passive */ } }
      }, { capture: true, passive: false });
    }

    // ---- UI detection -----------------------------------------------------------
    const uiMap = new WeakMap();
    const uiById = new Map();
    let uiSeq = 0;
    const UI_SKIP = new Set(['HTML', 'HEAD', 'BODY', 'SCRIPT', 'STYLE', 'LINK', 'META', 'TITLE', 'CANVAS', 'SVG', 'PATH', 'BR', 'HR']);
    const UI_INTERACTIVE = new Set(['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'A', 'LABEL']);
    function uiCandidate(el) {
      if (!el || el.nodeType !== 1 || UI_SKIP.has(el.tagName)) return false;
      if (el.id === 'lw-overlay' || el.id === 'loomweave-scene') return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      // Skip full-window backdrop containers; they are layout, not UI widgets.
      if (r.width * r.height > innerWidth * innerHeight * 0.8) return false;
      const ownText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
      if (UI_INTERACTIVE.has(el.tagName) || ownText) return true;
      if (el.id || (el.className && typeof el.className === 'string' && el.className.trim())) return true;
      if (cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent') return true;
      return /^(H[1-6]|P|LI|SPAN|DIV|SECTION|ASIDE|HEADER|FOOTER|NAV|IMG)$/.test(el.tagName) && (cs.borderWidth !== '0px' || cs.pointerEvents === 'auto');
    }
    function uiLabel(el) {
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return String(el.value || el.placeholder || '');
      return String(el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    }
    function uiDesc(el) {
      if (!el) return null;
      let uid = uiMap.get(el);
      if (!uid) { uid = 'ui_' + (++uiSeq); uiMap.set(el, uid); }
      uiById.set(uid, el);
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        uid, tag: el.tagName.toLowerCase(), id: el.id || '', cls: typeof el.className === 'string' ? el.className.trim() : '',
        text: uiLabel(el), rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
        color: cs.color, backgroundColor: cs.backgroundColor, fontSize: Math.round(parseFloat(cs.fontSize) || 14),
        fontWeight: cs.fontWeight, opacity: Number(cs.opacity), display: cs.display,
        checked: el.checked === true, isInput: UI_INTERACTIVE.has(el.tagName) && 'value' in el
      };
    }
    function uiSetStyle(el, key, v) {
      if (key === 'text') {
        if (UI_INTERACTIVE.has(el.tagName) && 'value' in el) el.value = String(v ?? '');
        else el.textContent = String(v ?? '');
      } else if (key === 'value') {
        if ('value' in el) el.value = String(v ?? '');
      } else if (key === 'checked') {
        if ('checked' in el) el.checked = !!v;
      } else if (['left', 'top', 'width', 'height', 'fontSize'].includes(key)) {
        if ((key === 'left' || key === 'top' || key === 'width' || key === 'height') && getComputedStyle(el).position === 'static') el.style.position = 'absolute';
        el.style[key] = typeof v === 'number' ? v + 'px' : String(v);
      } else if (['color', 'backgroundColor', 'fontWeight', 'opacity', 'display', 'visibility', 'borderColor'].includes(key)) {
        el.style[key] = String(v);
      }
    }
    const desc = (h) => ({
      mode: h.mode || (h.scene ? '3d' : h.canvas ? '2d' : 'unknown'),
      hasScene: !!h.scene, hasCamera: !!h.camera, hasRenderer: !!h.renderer,
      hasCanvas: !!h.canvas, hasWorld: h.world != null, hasObjects: !!h.objects,
      objects: h.objects ? Object.keys(h.objects) : []
    });
    window.mountLoomWeave = (handle) => {
      window.__lw = handle || {};
      // Plain-data event for the preload (which owns the IPC channel).
      window.dispatchEvent(new CustomEvent('lw:mounted', { detail: desc(window.__lw) }));
      return true;
    };
    window.__loomweave = {
      listObjects: () => Object.keys(window.__lw?.objects || {}),
      // Which capability the project handed over (plain data for the editor).
      capabilities: () => {
        const h = window.__lw || {};
        return {
          fields: typeof h.fields === 'function',
          getField: typeof h.getField === 'function',
          setField: typeof h.setField === 'function',
          save: typeof h.save === 'function',
          select: typeof h.select === 'function',
          create: typeof h.create === 'function',
          remove: typeof h.remove === 'function',
          // Play mode: the project takes over pointer/keyboard for gameplay and
          // the editor suspends selection, gizmo and orbit until it ends.
          play: typeof h.setRunning === 'function',
          three: !!h.THREE
        };
      },
      setRunning: (on) => {
        const h = window.__lw;
        if (!h || typeof h.setRunning !== 'function') return null;
        try { return h.setRunning(!!on); } catch { return null; }
      },
      // Pause / freeze: stop every game-loop driver and input path while
      // keeping the DOM alive for UI detection and inspector edits.
      setFrozen: (on) => {
        const next = !!on;
        if (next === frozen) return frozen;
        frozen = next;
        try { window.postMessage({ __lwFrozen: frozen }, '*'); } catch { /* ignore */ }
        if (frozen) {
          // Hide the pointer-lock release from the page: its pointerlockchange
          // handler is swallowed by the guard, and unfreeze re-locks the same
          // element so a running game resumes exactly where it stopped.
          try {
            lockTarget = document.pointerLockElement || null;
            if (lockTarget) document.exitPointerLock?.();
          } catch { /* no lock */ }
          // Park CSS / WAAPI animations so HUD animations freeze too.
          try {
            for (const a of (document.getAnimations ? document.getAnimations() : [])) {
              if (a.playState === 'running') { a.pause(); pausedAnims.push(a); }
            }
          } catch { /* ignore */ }
          // Pause playing media and suspend WebAudio.
          try {
            for (const m of document.querySelectorAll('audio,video')) {
              if (!m.paused && !m.ended) { m.pause(); pausedMedia.push(m); }
            }
          } catch { /* ignore */ }
          try {
            for (const c of audioCtxs) {
              if (c.state === 'running') { c.suspend().catch(() => {}); pausedAudioCtx.add(c); }
            }
          } catch { /* ignore */ }
        } else {
          // Release queued animation frames.
          const queued = [...frozenRaf.entries()];
          frozenRaf.clear();
          for (const [id, cb] of queued) {
            activeRaf.set(id, origRAF((t) => { activeRaf.delete(id); if (typeof cb === 'function') cb(t); }));
          }
          // Release parked timeouts with their original delay.
          const timers = [...frozenTimers.entries()];
          frozenTimers.clear();
          for (const [id, tm] of timers) {
            activeTimers.set(id, origSetTimeout(() => {
              activeTimers.delete(id);
              if (typeof tm.fn === 'function') {
                try { tm.fn(...tm.args); } catch (e) { origSetTimeout(() => { throw e; }, 0); }
              }
            }, tm.delay));
          }
          // Release parked idle callbacks.
          if (origRIC) {
            const idles = [...frozenIdle.entries()];
            frozenIdle.clear();
            for (const [id, it] of idles) {
              activeIdle.set(id, origRIC((d) => { activeIdle.delete(id); if (typeof it.cb === 'function') it.cb(d); }, it.opts));
            }
          }
          for (const a of pausedAnims.splice(0)) { try { a.play(); } catch { /* ignore */ } }
          for (const m of pausedMedia.splice(0)) { try { const p = m.play(); if (p && p.catch) p.catch(() => {}); } catch { /* ignore */ } }
          for (const c of [...pausedAudioCtx]) { try { c.resume().catch(() => {}); } catch { /* ignore */ } }
          pausedAudioCtx.clear();
          // Re-acquire pointer lock on the element that held it. If the browser
          // refuses, announce the real (unlocked) state so the page can react.
          const t = lockTarget; lockTarget = null;
          if (t && document.pointerLockElement !== t && typeof t.requestPointerLock === 'function') {
            try {
              const p = t.requestPointerLock();
              if (p && typeof p.catch === 'function') {
                p.catch(() => { try { document.dispatchEvent(new Event('pointerlockchange')); } catch { /* ignore */ } });
              }
            } catch {
              try { document.dispatchEvent(new Event('pointerlockchange')); } catch { /* ignore */ }
            }
          }
        }
        return frozen;
      },
      isFrozen: () => frozen,
      // Detect HTML / code-rendered UI in the running page (no manual add).
      listUI: () => {
        try {
          for (const [uid, el] of uiById) if (!el.isConnected) uiById.delete(uid);
          const out = [];
          for (const el of document.querySelectorAll('*')) {
            if (!uiCandidate(el)) continue;
            const d = uiDesc(el);
            if (d) out.push(d);
            if (out.length >= 200) break;
          }
          return out;
        } catch { return []; }
      },
      uiPick: (x, y) => {
        try {
          let el = document.elementFromPoint(x, y);
          while (el && !uiCandidate(el)) el = el.parentElement;
          if (el) return uiDesc(el);
          // HUD overlays often use pointer-events:none, so elementFromPoint
          // sees the WebGL canvas behind them. Fall back only to a SMALL
          // pointer-events:none widget containing the point: a large backdrop
          // must never swallow a click meant for a 3D scene object while paused.
          let best = null, bestArea = Infinity;
          const cap = innerWidth * innerHeight * 0.3;
          for (const cand of uiById.values()) {
            if (!cand.isConnected || !uiCandidate(cand)) continue;
            if (getComputedStyle(cand).pointerEvents !== 'none') continue;
            const r = cand.getBoundingClientRect();
            const area = r.width * r.height;
            if (area >= cap || area >= bestArea) continue;
            if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) { bestArea = area; best = cand; }
          }
          return uiDesc(best);
        } catch { return null; }
      },
      uiInfo: (uid) => {
        const el = uiById.get(String(uid || ''));
        return uiDesc(el && el.isConnected ? el : null);
      },
      uiSet: (uid, patch) => {
        const el = uiById.get(String(uid || ''));
        if (!el || !el.isConnected || !patch || typeof patch !== 'object') return null;
        try {
          for (const [k, v] of Object.entries(patch)) uiSetStyle(el, k, v);
          return uiDesc(el);
        } catch { return null; }
      },
      isPlaying: () => {
        const h = window.__lw;
        if (!h || typeof h.isPlaying !== 'function') return null;
        try { return !!h.isPlaying(); } catch { return null; }
      },
      // After the editor moved a live object, let the project re-derive
      // whatever depends on transforms (colliders, spawn points, ...).
      syncColliders: () => {
        const h = window.__lw;
        if (!h || typeof h.syncColliders !== 'function') return null;
        try { return h.syncColliders(); } catch { return null; }
      },
      // Test hook: is an element with this id currently shown (not display:none)?
      evalHudVisible: (id) => {
        const el = document.getElementById(String(id || 'fps-hud'));
        if (!el) return false;
        return getComputedStyle(el).display !== 'none' && el.style.display !== 'none';
      },
      // Editable field schema for one object: [{ key, label, type, value, options? }].
      // The project's `fields(id)` decides what is editable; LoomWeave only
      // renders and writes it back. Unknown/complex values are sent as JSON text.
      describe: (id) => {
        const h = window.__lw;
        const o = h?.objects?.[id];
        if (!o || typeof h.fields !== 'function') return null;
        try {
          const list = h.fields(id, o);
          if (!Array.isArray(list)) return null;
          return list.map((f) => {
            const value = typeof h.getField === 'function' ? h.getField(id, f.key, o) : (o.userData && o.userData[f.key]);
            return { key: String(f.key), label: String(f.label || f.key), type: f.type || inferType(value), options: Array.isArray(f.options) ? f.options : undefined, value: plain(value), fid: f.fid ? String(f.fid) : undefined };
          });
        } catch (e) { return null; }
      },
      // Write one custom field. Returns the new value (re-read) or null on failure.
      writeField: (id, key, value) => {
        const h = window.__lw;
        const o = h?.objects?.[id];
        if (!o || !h || typeof h.setField !== 'function') return null;
        try {
          const ok = h.setField(id, key, value, o);
          if (ok === false) return null;
          const back = typeof h.getField === 'function' ? h.getField(id, key, o) : (o.userData && o.userData[key]);
          return plain(back);
        } catch (e) { return null; }
      },
      // Ask the project to persist its own data (server, file, ...).
      saveProject: async () => {
        const h = window.__lw;
        if (typeof h?.save !== 'function') return { supported: false };
        try { const r = await h.save(); return { supported: true, ok: r !== false, detail: plain(r) }; } catch (e) { return { supported: true, ok: false, error: String(e && e.message || e) }; }
      },
      // External selection: tell the project which object LoomWeave selected.
      selectObject: (id) => {
        const h = window.__lw;
        if (typeof h?.select !== 'function') return false;
        try { h.select(id || null); return true; } catch { return false; }
      },
      // Add / remove objects through the project's own constructor so the
      // new object is a real one (record + mesh), not a bare Three node.
      createObject: (kind, fields) => {
        const h = window.__lw;
        if (typeof h?.create !== 'function') return null;
        try { const id = h.create(kind, fields || {}); return id == null ? null : String(id); } catch { return null; }
      },
      removeObject: (id) => {
        const h = window.__lw;
        if (typeof h?.remove !== 'function') return false;
        try { return h.remove(id) !== false; } catch { return false; }
      },
      read: (id) => {
        const o = window.__lw?.objects?.[id];
        if (!o) return null;
        if (o.isObject3D) return { position: o.position.toArray(), rotation: [o.rotation.x, o.rotation.y, o.rotation.z], scale: o.scale.toArray(), name: o.name || '' };
        if (typeof o.bounds === 'function') { const b = o.bounds(); return { bounds: [b.x, b.y, b.w, b.h], name: o.name || '' }; }
        if (o.x !== undefined) return { position: [o.x, o.y, o.z || 0], name: o.name || '' };
        return { name: o.name || '' };
      },
      write: (id, props) => {
        const o = window.__lw?.objects?.[id];
        if (!o) return false;
        if (o.isObject3D) {
          if (props.position) o.position.set(props.position[0], props.position[1], props.position[2]);
          if (props.rotation) o.rotation.set(props.rotation[0], props.rotation[1], props.rotation[2]);
          if (props.scale) o.scale.set(props.scale[0], props.scale[1], props.scale[2]);
          return true;
        }
        if (typeof o.setBounds === 'function' && props.bounds) { o.setBounds(props.bounds); return true; }
        if (o.x !== undefined) {
          if (props.position) { o.x = props.position[0]; o.y = props.position[1]; if (o.z !== undefined) o.z = props.position[2]; }
          return true;
        }
        return false;
      },
      pick: (x, y) => {
        const h = window.__lw;
        if (!h) return null;
        if (typeof h.raycast === 'function') return h.raycast(x, y) || null;
        if (typeof h.pick === 'function') return h.pick(x, y) || null;
        return null;
      },
      // Bounding volume for the selection frame. Returns the object's local
      // bounding box corners transformed by its world matrix, so the frame
      // hugs a rotated object (an oriented box) instead of the looser
      // world-space AABB. `corners` is 8 points; `min`/`max` is the world AABB
      // for callers that only need extent.
      bounds: (id) => {
        const h = window.__lw;
        const o = h?.objects?.[id];
        if (!o || !o.isObject3D) {
          if (o && typeof o.bounds === 'function') { try { const b = o.bounds(); return { min: [b.x, b.y, 0], max: [b.x + b.w, b.y + b.h, 0] }; } catch { return null; } }
          return null;
        }
        // Prefer the project's handed-over THREE; otherwise derive the classes
        // from the object's own prototype chain (a project that never passed
        // THREE still gets a hugging box; EdgesGeometry needs the real module,
        // so the outline is simply absent in that case).
        const T = h.THREE || {
          Box3: o.geometry?.boundingBox?.constructor,
          Matrix4: o.matrixWorld?.constructor,
          Vector3: o.position?.constructor,
          EdgesGeometry: null
        };
        if (!T.Box3 || !T.Matrix4 || !T.Vector3) return null;
        try {
          o.updateWorldMatrix(true, true);
          // Geometry-space bounding box == the object's local frame, so its
          // 8 corners pushed through matrixWorld form an oriented box that
          // hugs the object even when rotated. For groups, union the local
          // boxes of every mesh descendant (each expressed in `o`'s frame).
          const local = new T.Box3();
          const inv = new T.Matrix4().copy(o.matrixWorld).invert();
          o.traverse((n) => {
            if (!n.geometry) return;
            if (!n.geometry.boundingBox) n.geometry.computeBoundingBox();
            const b = n.geometry.boundingBox.clone();
            // n's geometry -> world -> o's frame
            b.applyMatrix4(n.matrixWorld);
            b.applyMatrix4(inv);
            local.union(b);
          });
          if (local.isEmpty()) return null;
          const corners = [];
          for (let i = 0; i < 8; i++) {
            const v = new T.Vector3((i & 1) ? local.max.x : local.min.x, (i & 2) ? local.max.y : local.min.y, (i & 4) ? local.max.z : local.min.z);
            v.applyMatrix4(o.matrixWorld);
            corners.push([v.x, v.y, v.z]);
          }
          const world = new T.Box3().setFromPoints(corners.map((c) => new T.Vector3(c[0], c[1], c[2])));
          // Outline: the mesh's own silhouette edges (EdgesGeometry drops the
          // diagonals between coplanar triangles), in world space so the
          // editor can project them through its camera copy. Capped so a
          // heavy mesh cannot flood the IPC channel.
          const edges = [];
          if (T.EdgesGeometry) {
            try {
              let budget = 720;
              o.traverse((n) => {
                if (!n.geometry || budget <= 0) return;
                const eg = new T.EdgesGeometry(n.geometry, 28);
                const pos = eg.attributes.position;
                const a = new T.Vector3(), b2 = new T.Vector3();
                for (let i = 0; i + 1 < pos.count && budget > 0; i += 2) {
                  a.fromBufferAttribute(pos, i).applyMatrix4(n.matrixWorld);
                  b2.fromBufferAttribute(pos, i + 1).applyMatrix4(n.matrixWorld);
                  edges.push([a.x, a.y, a.z, b2.x, b2.y, b2.z]);
                  budget--;
                }
                eg.dispose();
              });
            } catch { /* non-mesh geometry: outline simply absent */ }
          }
          return { min: world.min.toArray(), max: world.max.toArray(), corners, edges: edges.length ? edges : null };
        } catch { return null; }
      },
      // Repaint one frame without advancing game logic. Used while paused so
      // scene edits (transform / fields) are visible even though rAF is frozen.
      redraw: () => {
        const h = window.__lw;
        if (!h) return false;
        try {
          if (typeof h.draw === 'function') { h.draw(); return true; }
          if (h.renderer && h.scene && h.camera) { h.renderer.render(h.scene, h.camera); return true; }
          return false;
        } catch { return false; }
      },
      // Re-emit resize so the project re-fits its renderer/camera after the
      // BrowserView's bounds changed (the page may have loaded at 1x1).
      resize: () => { try { window.dispatchEvent(new Event('resize')); return true; } catch { return false; } },
      // Render-scale override. The project's own renderer keeps its size (CSS
      // pixels), but draws at `scale` pixels per CSS pixel. This is the cheap
      // lever on a weak GPU: 0.5 => a quarter of the fragment work. Returns the
      // effective ratio, or null when the project exposes no renderer.
      setResolution: (scale) => {
        const r = window.__lw?.renderer;
        if (!r || typeof r.setPixelRatio !== 'function') return null;
        try {
          const base = window.__lwLoomBaseRatio || (window.__lwLoomBaseRatio = r.getPixelRatio ? r.getPixelRatio() : 1);
          const ratio = scale > 0 ? Math.min(base, scale) : base;
          r.setPixelRatio(ratio);
          if (typeof r.getSize === 'function') { const s = { x: 0, y: 0 }; r.getSize(s); r.setSize(s.x, s.y, false); }
          return r.getPixelRatio ? r.getPixelRatio() : ratio;
        } catch { return null; }
      },
      // Self-test hook: synthesise a real pointer click at page coords so the
      // relay path (capture listener -> ipc -> editor) is exercised end to end.
      testPointer: (x, y, button) => {
        try {
          const target = document.elementFromPoint(x, y) || document.body;
          const init = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: button || 0, pointerId: 1, isPrimary: true };
          target.dispatchEvent(new PointerEvent('pointerdown', init));
          target.dispatchEvent(new PointerEvent('pointerup', init));
          return target.tagName;
        } catch (e) { return 'ERR ' + (e && e.message); }
      },
      // The editor's selection box / gizmo must be visible ABOVE the project,
      // but a BrowserView always covers the editor's own DOM. So the editor
      // projects the geometry itself (it owns the camera copy) and sends the
      // result as plain polylines; we draw them on a transparent canvas that
      // sits on top of the project page and never takes pointer events.
      drawOverlay: (shape) => {
        try {
          let cv = document.getElementById('lw-overlay');
          if (!cv) {
            cv = document.createElement('canvas');
            cv.id = 'lw-overlay';
            cv.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
            document.body.appendChild(cv);
            addEventListener('resize', () => { cv.width = innerWidth; cv.height = innerHeight; });
          }
          const dpr = Math.min(devicePixelRatio || 1, 2);
          if (cv.width !== Math.round(innerWidth * dpr) || cv.height !== Math.round(innerHeight * dpr)) { cv.width = Math.round(innerWidth * dpr); cv.height = Math.round(innerHeight * dpr); }
          const ctx = cv.getContext('2d');
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.clearRect(0, 0, innerWidth, innerHeight);
          for (const s of (shape && shape.lines) || []) {
            if (!s.pts || s.pts.length < 2) continue;
            ctx.strokeStyle = s.color || '#e8b04a';
            ctx.lineWidth = s.width || 1.5;
            ctx.beginPath();
            ctx.moveTo(s.pts[0][0], s.pts[0][1]);
            for (let i = 1; i < s.pts.length; i++) ctx.lineTo(s.pts[i][0], s.pts[i][1]);
            ctx.stroke();
          }
          for (const h of (shape && shape.hits) || []) {
            // Invisible 12px hit zones are resolved editor-side (pickGizmo);
            // here we only draw the handle dots for visibility.
            ctx.fillStyle = h.color || '#e8b04a';
            ctx.beginPath(); ctx.arc(h.x, h.y, h.r || 3, 0, Math.PI * 2); ctx.fill();
          }
          if (shape && shape.uiRect) {
            const [x, y, w, h] = shape.uiRect;
            ctx.save();
            ctx.strokeStyle = '#e8b04a';
            ctx.lineWidth = 2;
            ctx.setLineDash([6, 3]);
            ctx.strokeRect(x - 2, y - 2, w + 4, h + 4);
            ctx.setLineDash([]);
            if (shape.uiLabel) {
              ctx.font = '11px "Microsoft YaHei", sans-serif';
              const tw = Math.min(ctx.measureText(shape.uiLabel).width + 10, 260);
              ctx.fillStyle = '#e8b04a';
              ctx.fillRect(x - 2, Math.max(0, y - 20), tw, 18);
              ctx.fillStyle = '#141414';
              ctx.fillText(shape.uiLabel, x + 3, Math.max(13, y - 7));
            }
            ctx.restore();
          }
          return true;
        } catch (e) { return 'ERR ' + (e && e.message); }
      },
      camera: () => {
        const h = window.__lw;
        const cam = h && h.camera;
        const r = h && h.renderer;
        if (!cam || !cam.isCamera) return null;
        const el = (r && r.domElement) || (h.canvas) || null;
        const size = el ? [el.clientWidth, el.clientHeight] : [innerWidth, innerHeight];
        cam.updateMatrixWorld();
        return {
          type: cam.isOrthographicCamera ? 'ortho' : 'persp',
          projection: cam.projectionMatrix.toArray(),
          view: cam.matrixWorldInverse.toArray(),
          world: cam.matrixWorld.toArray(),
          position: cam.position.toArray(),
          size
        };
      },
      setCamera: (pos, target) => {
        const cam = window.__lw?.camera;
        if (!cam || !cam.isCamera) return false;
        try {
          cam.position.set(pos[0], pos[1], pos[2]);
          if (target) cam.lookAt(target[0], target[1], target[2]);
          cam.updateMatrixWorld(true);
          return true;
        } catch { return false; }
      }
    };
  }
});

// The main world announces the mount through a DOM event carrying plain data.
window.addEventListener('lw:mounted', (e) => post('mounted', e.detail));
window.addEventListener('error', (e) => post('error', String(e.message || e)));
window.addEventListener('unhandledrejection', (e) => post('error', String((e.reason && e.reason.stack) || e.reason)));
window.addEventListener('DOMContentLoaded', () => post('ready', { href: location.href }));

// Pointer relay: a BrowserView is its own OS-level layer and always sits above
// the editor's DOM, so the editor cannot put an interactive overlay on top of
// the running project. Instead the project page keeps receiving the raw events
// and we forward a normalised copy to the editor, which draws the selection /
// gizmo in its own (non-interactive) overlay and drives navigation through
// 'preview:exec'. The editor ignores the events it does not consume, so the
// project still gets its own input (OrbitControls, clicks, etc.) untouched.
const RELAY = ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'contextmenu'];
// While the page is frozen, its MAIN-world guard swallows input events (so
// the game never sees them) and forwards normalized pointer/wheel data by
// postMessage. The isolated relay below stays idle during freeze to avoid
// duplicate events; this flag mirrors the main-world freeze state.
let frozenMirror = false;
window.addEventListener('message', (e) => {
  const d = e.data;
  if (!d || typeof d !== 'object') return;
  if (typeof d.__lwFrozen === 'boolean') { frozenMirror = d.__lwFrozen; return; }
  if (d.__lwShortcut) { post('shortcut', d.__lwShortcut); return; }
  if (d.__lwRelay) post('input', d.__lwRelay);
});
for (const t of RELAY) {
  window.addEventListener(t, (e) => {
    if (frozenMirror) return;
    if (t === 'contextmenu') { e.preventDefault(); }
    const d = {
      type: t, button: e.button, buttons: e.buttons, shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey,
      x: e.clientX, y: e.clientY, w: innerWidth, h: innerHeight, pointerId: e.pointerId
    };
    if (t === 'wheel') { d.deltaY = e.deltaY; d.deltaX = e.deltaX; }
    post('input', d);
  }, { capture: true, passive: t !== 'wheel' && t !== 'contextmenu' });
}
