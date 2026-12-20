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
      bounds: (id) => {
        const h = window.__lw;
        const o = h?.objects?.[id];
        if (!o) return null;
        if (o.isObject3D && h.THREE) {
          try { const b = new h.THREE.Box3().setFromObject(o); return { min: b.min.toArray(), max: b.max.toArray() }; } catch { return null; }
        }
        if (typeof o.bounds === 'function') { try { const b = o.bounds(); return { min: [b.x, b.y, 0], max: [b.x + b.w, b.y + b.h, 0] }; } catch { return null; } }
        return null;
      },
      redraw: () => { const h = window.__lw; if (h && typeof h.draw === 'function') { try { h.draw(); } catch { /* project's problem */ } } },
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
