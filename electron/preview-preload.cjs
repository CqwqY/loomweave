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
      redraw: () => { const h = window.__lw; if (h && typeof h.draw === 'function') { try { h.draw(); } catch { /* project's problem */ } } },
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
for (const t of RELAY) {
  window.addEventListener(t, (e) => {
    if (t === 'contextmenu') { e.preventDefault(); }
    const d = {
      type: t, button: e.button, buttons: e.buttons, shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey,
      x: e.clientX, y: e.clientY, w: innerWidth, h: innerHeight, pointerId: e.pointerId
    };
    if (t === 'wheel') { d.deltaY = e.deltaY; d.deltaX = e.deltaX; }
    post('input', d);
  }, { capture: true, passive: t !== 'wheel' && t !== 'contextmenu' });
}
