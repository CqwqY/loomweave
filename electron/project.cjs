// Project: a working directory that opts into being a LoomWeave project.
//
// The marker is `loomweave.project.json` in the root:
//   { "mode": "3d" | "2d", "entry": "src/main.js", "three": "three" }
//
// "entry" is an ES module that calls `mountLoomWeave({ scene, camera, renderer })`
// (exposed as a global by the preview bridge) so the editor can bind the live
// document to the project's own Three.js instance instead of a toy copy.
// "three" is the bare specifier the project imports; it is served from the
// project's own node_modules when present, else from the bundled copy.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const PROJECT_FILE = 'loomweave.project.json';
const DEFAULTS = { mode: '3d', entry: 'src/main.js', three: 'three' };
const { stripTypeScriptTypes } = (() => {
  // Experimental in Node 22; silence the warning, we only use the stable strip mode.
  const origEmit = process.emitWarning;
  process.emitWarning = (w, ...rest) => (String(w).includes('stripTypeScriptTypes') ? undefined : origEmit(w, ...rest));
  try { return require('node:module'); } finally { process.emitWarning = origEmit; }
})();

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream', '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav'
};

class Project {
  constructor({ ws, log }) {
    this.ws = ws;                // Workspace instance (path confinement)
    this.log = log || (() => {});
    this.config = null;
    this.server = null;
    this.port = 0;
    this.origin = '';
  }

  // Read the marker from the current workspace root. Returns null when the
  // directory is not a LoomWeave project (so the UI can offer to create one).
  readConfig() {
    if (!this.ws.root) return null;
    const file = path.join(this.ws.root, PROJECT_FILE);
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
    try {
      const cfg = JSON.parse(raw);
      return this.normalize(cfg);
    } catch (err) {
      throw new Error(`${PROJECT_FILE} is not valid JSON: ${err.message}`);
    }
  }

  normalize(cfg) {
    const mode = cfg?.mode === '2d' ? '2d' : cfg?.mode === '3d' ? '3d' : DEFAULTS.mode;
    const entry = typeof cfg?.entry === 'string' && cfg.entry.trim() ? cfg.entry.trim().replace(/\\/g, '/').replace(/^\/+/, '') : DEFAULTS.entry;
    const three = typeof cfg?.three === 'string' && cfg.three.trim() ? cfg.three.trim() : DEFAULTS.three;
    // devUrl: the project's own dev server (Vite/webpack/etc). When set, the
    // preview iframe loads it directly and LoomWeave injects its bridge; the
    // project runs with its real toolchain instead of our static server.
    const devUrl = typeof cfg?.devUrl === 'string' && /^https?:\/\//.test(cfg.devUrl.trim()) ? cfg.devUrl.trim() : '';
    const entryDir = entry.includes('/') ? entry.slice(0, entry.lastIndexOf('/')) : '';
    return { mode, entry, three, devUrl, entryDir, name: cfg?.name || path.basename(this.ws.root || '') };
  }

  // Create / update the marker inside the workspace. Throws on escape.
  writeConfig(partial) {
    if (!this.ws.root) throw new Error('no workspace open');
    const merged = this.normalize({ ...(this.readConfig() || DEFAULTS), ...partial });
    this.ws.resolve(PROJECT_FILE); // confinement check (also rejects when no root)
    fs.writeFileSync(path.join(this.ws.root, PROJECT_FILE), JSON.stringify(merged, null, 2) + '\n', 'utf8');
    this.config = merged;
    return merged;
  }

  // Serve the workspace over HTTP so an ES-module entry with bare `three`
  // imports can run unchanged. The import map is injected into a generated
  // HTML shell; `/three` resolves to the project's own copy when present.
  async start() {
    await this.stop();
    const cfg = this.readConfig();
    this.config = cfg || this.normalize(DEFAULTS);
    return this._listen(this.config);
  }

  // Start with a config chosen by the caller (a discovered scene that is not
  // persisted as loomweave.project.json). Nothing is written to disk.
  async startWith(cfg) {
    await this.stop();
    this.config = this.normalize(cfg);
    return this._listen(this.config);
  }

  async _listen(cfg) {
    const root = this.ws.root;
    if (!root) throw new Error('no workspace open');
    this.threeDir = cfg.devUrl ? null : this.resolveThreeDir(root);
    const server = http.createServer((req, res) => this._onRequest(req, res));
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    this.server = server;
    this.port = server.address().port;
    this.origin = `http://127.0.0.1:${this.port}`;
    this.log(`project server ${this.origin} (${cfg.mode}d, ${cfg.devUrl ? 'dev server ' + cfg.devUrl : 'entry ' + cfg.entry})`);
    return this.origin;
  }

  // Write a minimal, real entry for a new project so "link" works on day one.
  // Never overwrites an existing entry. The template mounts LoomWeave with the
  // objects the project itself owns; the editor never creates a second scene.
  scaffold(mode, entry) {
    if (!this.ws.root) throw new Error('no workspace open');
    const target = this.ws.resolve(entry);
    if (fs.existsSync(target)) return false;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, mode === '2d' ? TEMPLATE_2D(entry) : TEMPLATE_3D(entry), 'utf8');
    if (mode === '3d' && !fs.existsSync(path.join(this.ws.root, 'node_modules', 'three'))) {
      // The editor serves its bundled three when the project has none, so no
      // install step is required for the first run.
      try { this.ws.write('package.json', JSON.stringify({ name: path.basename(this.ws.root), private: true, type: 'module', dependencies: { three: '*' } }, null, 2) + '\n'); } catch { /* keep going */ }
    }
    return true;
  }

  async stop() {
    if (!this.server) return;
    const s = this.server;
    this.server = null;
    await new Promise((resolve) => s.close(() => resolve()));
  }

  // Where bare `three` resolves. Prefer the project's node_modules (the real
  // dependency the user installs), fall back to the editor's bundled copy.
  // The whole package directory is served under /__three/ so relative imports
  // inside the build (./three.core.js) and three/addons/* resolve unchanged.
  resolveThreeDir(root) {
    const candidates = [
      path.join(root, 'node_modules', 'three'),
      path.join(__dirname, '..', 'node_modules', 'three'),
      // Portable build: node_modules is not shipped; the module build is
      // copied to vendor-three/ by scripts/sync-portable.mjs.
      path.join(__dirname, '..', 'vendor-three', 'node_modules', 'three')
    ];
    for (const abs of candidates) {
      if (fs.existsSync(path.join(abs, 'build', 'three.module.js'))) return abs;
    }
    throw new Error('three not found: run `npm install three` in the project');
  }

  // The in-page bridge is electron/preview-preload.cjs (BrowserView preload):
  // it defines window.mountLoomWeave()/__loomweave and relays to main over IPC.

  shellHtml(cfg) {
    // The entry's own static imports are rewritten to /__three/ URLs by the
    // server. The shell takes THREE from the entry module (entry.THREE) rather
    // than importing 'three' a second time: two imports of the same module
    // URL from one page are one module anyway, and going through the entry keeps
    // a single instance for the project. Falls back to a direct import when the
    // entry does not re-export it.
    const threeUrl = '/__three/build/three.module.js';
    const head = `<script type="importmap">{"imports":{"${cfg.three}":"${threeUrl}","three/addons/":"/__three/examples/jsm/"}}</script>`;
    // The saved scene document is what the user edited in the editor. Inject
    // it as #loomweave-scene before the entry runs, so mount() builds the
    // real scene instead of falling back to hardcoded demo content.
    let sceneTag = '';
    try {
      const rel = this.ws.resolve('scene.loomweave.json');
      const raw = fs.readFileSync(rel, 'utf8');
      const safe = raw.replace(/<\/script/gi, '<\\/script');
      sceneTag = `<script id="loomweave-scene" type="application/json">${safe}</script>`;
    } catch { /* no saved scene yet: the entry uses its own fallback */ }
    const body = `<script type="module">
  import * as entry from '/__entry';
  if (entry && typeof entry.mount === 'function') {
    const THREE = entry.THREE || await import(${JSON.stringify(threeUrl)});
    await entry.mount({ mount: window.mountLoomWeave, THREE });
  } else if (typeof entry.default === 'function') {
    await entry.default({ mount: window.mountLoomWeave });
  } else if (entry && typeof entry.createApp === 'function') {
    await entry.createApp({ mount: window.mountLoomWeave });
  }
</script>`;
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>LoomWeave preview</title>
<style>html,body{margin:0;height:100%;background:#050505;overflow:hidden}canvas{display:block}</style>
${head}${sceneTag}
</head><body>${body}</body></html>`;
  }

  _onRequest(req, res) {
    const url = new URL(req.url, 'http://x');
    // The editor page is loaded from file://, so the preview server must
    // allow cross-origin reads (module imports and selftest fetches).
    const send = (code, body, type) => {
      const isBuf = Buffer.isBuffer(body);
      const buf = isBuf ? body : Buffer.from(String(body ?? ''), 'utf8');
      res.writeHead(code, {
        'Content-Type': type || 'text/plain; charset=utf-8',
        'Content-Length': buf.length,
        'Cache-Control': 'no-cache',
        'Access-Control-Allow-Origin': '*'
      });
      res.end(buf);
    };
    if (req.method === 'OPTIONS') return send(204, '');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      // Re-read scene.loomweave.json on every shell load: edits made in the
      // editor after the server started must reach the next Play without a
      // server restart.
      return send(200, this.shellHtml(this.config), 'text/html; charset=utf-8');
    }
    // Three.js package: served verbatim from the resolved directory.
    if (url.pathname.startsWith('/__three/')) {
      // The three package is served verbatim: rewriting inside it would
      // corrupt string literals and its own relative imports already resolve.
      return this._serveFile(this.threeDir, url.pathname.slice('/__three/'.length), send, null, { rewrite: false });
    }
    if (url.pathname === '/__entry') {
      // Serve through the same pipeline as any project file so TypeScript is
      // stripped and relative/bare specifiers are rewritten for the browser.
      try {
        this.ws.resolve(this.config.entry);
      } catch (err) { return send(404, `entry not found: ${this.config.entry} (${err.message})`); }
      return this._serveFile(this.ws.root, this.config.entry, send, (rel) => this.ws.resolve(rel));
    }
    // Everything else: a file in the workspace, confined to the root.
    return this._serveFile(this.ws.root, decodeURIComponent(url.pathname).replace(/^\/+/, ''), send, (rel) => this.ws.resolve(rel));
  }

  // Serve a file from `base` after confirming `check(rel)` accepts it.
  // TypeScript is stripped on the fly (types only, no bundling) and module
  // specifiers are rewritten so extensionless relative imports resolve in the
  // browser. This is what lets a real Vite+TS project run unchanged.
  _serveFile(base, rel, send, check, { rewrite = true } = {}) {
    try {
      const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
      let abs = check ? check(clean) : path.resolve(base, clean);
      if (!check && !abs.startsWith(path.resolve(base) + path.sep)) return send(403, 'forbidden');
      let st = fs.statSync(abs);
      if (st.isDirectory()) {
        // Extensionless import hit a directory: serve its index.
        const idx = ['index.ts', 'index.js', 'index.mjs'].map((f) => path.join(abs, f)).find((f) => fs.existsSync(f));
        if (!idx) return send(404, 'is a directory');
        abs = idx; st = fs.statSync(abs);
      }
      const ext = path.extname(abs).toLowerCase();
      const isTs = ext === '.ts' || ext === '.tsx' || ext === '.jsx';
      const isCode = ext === '.js' || ext === '.mjs' || isTs;
      let body = fs.readFileSync(abs, 'utf8');
      if (isTs) {
        try { body = stripTypeScriptTypes(body, { mode: 'strip' }); }
        catch (err) { return send(500, `typescript strip failed in ${clean}: ${err.message}`); }
      }
      if (isCode && rewrite) body = this._rewriteSpecifiers(body, abs, base, check);
      const type = isCode ? 'text/javascript; charset=utf-8' : (MIME[ext] || 'application/octet-stream');
      return send(200, body, type);
    } catch (err) { return send(404, String(err.message)); }
  }

  // Rewrite `./x` -> `/x.ts` (resolved), and bare `three` -> `/__three/...`,
  // so the browser can follow the project's real import graph.
  _rewriteSpecifiers(src, abs, base, check) {
    const dirRel = path.relative(base, path.dirname(abs)).split(path.sep).join('/');
    return src.replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)(['"])([^'"]+)\2/g, (m, kw, q, spec) => {
      if (/^(node:|https?:|data:|#|\/)/.test(spec)) return m;
      if (spec === 'three' || spec.startsWith('three/')) {
        const sub = spec === 'three' ? 'build/three.module.js' : spec.slice('three/'.length);
        return `${kw}${q}/__three/${sub}${q}`;
      }
      if (spec.startsWith('.')) {
        const target = this._resolveOnDisk(path.dirname(abs), spec);
        if (!target) return m;
        const rel = path.relative(base, target).split(path.sep).join('/');
        const prefix = check ? '/' : '/';
        return `${kw}${q}${prefix}${rel}${q}`;
      }
      return m; // other bare specifiers: left for the project's own bundler
    });
  }

  _resolveOnDisk(dir, spec) {
    const b = path.resolve(dir, spec);
    const cands = [b, b + '.ts', b + '.tsx', b + '.js', b + '.mjs', b + '.jsx', path.join(b, 'index.ts'), path.join(b, 'index.js')];
    for (const c of cands) { try { if (fs.statSync(c).isFile()) return c; } catch { /* next */ } }
    return null;
  }
}

// Entry templates. Both follow the same contract: build the project's own
// scene/world, register the objects the editor may see by id, then call
// mount({ ...handle }). The editor reads transforms through the handle and
// writes back through it; the project's loop keeps running untouched.
function TEMPLATE_3D(entry) {
  return `// ${entry} - LoomWeave-linked Three.js entry.
// Your project owns the scene; LoomWeave reads and nudges it through mount().
import * as THREE from 'three';

export function mount({ mount }) {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(innerWidth, innerHeight);
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  document.body.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x050505);
  const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 0.1, 500);
  camera.position.set(6, 5, 8);
  camera.lookAt(0, 1, 0);

  scene.add(new THREE.AmbientLight(0xffffff, 0.5));
  const sun = new THREE.DirectionalLight(0xffffff, 1);
  sun.position.set(5, 10, 7);
  scene.add(sun);

  // Objects the editor can see, keyed by a stable id you choose.
  const objects = {};
  const add = (id, obj) => { obj.name = id; scene.add(obj); objects[id] = obj; return obj; };

  // Starter content, written only for empty directories (see project:create).
  const hero = add('hero', new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xc9c9c9 })));
  hero.position.set(0, 1, 0);
  add('floor', new THREE.Mesh(new THREE.BoxGeometry(14, 0.2, 14), new THREE.MeshStandardMaterial({ color: 0x262626 }))).position.set(0, -0.1, 0);

  // Optional: let the editor pick objects under the mouse.
  const raycaster = new THREE.Raycaster();
  function raycast(nx, ny) {
    raycaster.setFromCamera(new THREE.Vector2(nx, ny), camera);
    const hit = raycaster.intersectObjects(Object.values(objects), false)[0];
    return hit ? hit.object.name : null;
  }

  addEventListener('resize', () => {
    renderer.setSize(innerWidth, innerHeight);
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
  });

  renderer.setAnimationLoop(() => renderer.render(scene, camera));

  // The hand-off. Everything the editor does goes through these references.
  mount({ mode: '3d', scene, camera, renderer, objects, raycast });
  return { scene, camera, renderer, objects };
}
`;
}

function TEMPLATE_2D(entry) {
  return `// ${entry} - LoomWeave-linked Canvas 2D entry.
// Your project owns the canvas and world; LoomWeave reads and nudges them
// through mount(). Works with a plain canvas or any 2D engine that can expose
// objects with bounds().
export function mount({ mount }) {
const canvas = document.getElementById('game') || (() => {
  const c = document.createElement('canvas');
  document.body.appendChild(c);
  return c;
})();
canvas.width = 960;
canvas.height = 600;
const ctx = canvas.getContext('2d');

// Objects the editor can see. Each has bounds() and setBounds() so the
// editor can read and move them without knowing your engine.
function makeDot(id, x, y, r, color) {
  const o = {
    id, x, y, r, color,
    bounds() { return { x: this.x - this.r, y: this.y - this.r, w: this.r * 2, h: this.r * 2 }; },
    setBounds(b) { this.x = b.x + b.w / 2; this.y = b.y + b.h / 2; }
  };
  return o;
}
const objects = {
  p0: makeDot('p0', 240, 300, 18, '#4fc3f7'),
  p1: makeDot('p1', 720, 300, 18, '#ff8a65')
};

function draw() {
  ctx.fillStyle = '#050505';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (const o of Object.values(objects)) {
    ctx.beginPath();
    ctx.arc(o.x, o.y, o.r, 0, Math.PI * 2);
    ctx.fillStyle = o.color;
    ctx.fill();
  }
}

// Optional: hit test in canvas pixel coordinates.
function pick(px, py) {
  for (const o of Object.values(objects)) {
    const b = o.bounds();
    if (px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) return o.id;
  }
  return null;
}

(function loop() { requestAnimationFrame(loop); draw(); })();

// The hand-off. The editor drives these live objects, nothing is copied.
mount({ mode: '2d', canvas, ctx, objects, draw, pick });
return { canvas, ctx, objects, draw, pick };
}
`;
}

module.exports = { Project, PROJECT_FILE, DEFAULTS };
