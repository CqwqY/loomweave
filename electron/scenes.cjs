// Scenes: discover "scenes" in a real project.
//
// Rule (from the product owner): every file that *constitutes* a scene is a
// scene. If that file imports other files, they belong to the same scene.
// So a scene = an entry module + the transitive closure of what it imports.
//
// Real projects differ from the bundled example in one important way: the
// entry (index.html -> src/main.js) usually only boots things, while the
// scene is constructed deep inside (src/core/Game.js). So detection starts
// from ENTRIES and follows the import graph, instead of requiring the entry
// itself to say `new Scene`:
//   1. Entries, in priority order:
//        a. HTML pages: <script type="module" src="..."> (and plain src=).
//        b. Files nothing else in the project imports (roots of the graph)
//           that reach a scene-ish constructor through their imports.
//   2. A file is "scene-ish" when it constructs new THREE.Scene / Scene /
//      WebGLRenderer / a *Scene|*World|*Stage|*Level class, getContext('2d'),
//      or mounts a canvas and starts a loop.
//   3. Noise is dropped before anything else: test/spec scripts, `tools/`,
//      `scripts/`, `test(s)/`, `__tests__/`, Android/iOS/Electron build output
//      (`android/`, `ios/`, `www/`, `platforms/`), `*-check/-probe/-test`
//      files at the repo root. Those contain the same keywords by accident.
//   4. Import edges come from static import/export ... from, import(...) and
//      dynamic import with extensionless resolution.
const fs = require('node:fs');
const path = require('node:path');

const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', '.git', 'out', 'coverage', '.cache', 'release',
  // Build output / native shells: never source entries.
  'android', 'ios', 'www', 'platforms', '.gradle', '.idea', 'capacitor',
  // Tooling and tests.
  'tools', 'scripts', 'script', 'test', 'tests', '__tests__', '__mocks__', 'spec', 'e2e', 'cypress', 'playwright'
]);
const NOISE_FILE_RE = /(^|[-_.])(test|spec|check|probe|bench|debug|demo)[-_.]?\.(m?js|cjs|ts|tsx|jsx)$|^(?:test|spec)[-_.]/i;
const IMPORT_RE = /(?:^|[^\w$])(?:import|export)\s*(?:[\s\S]*?\sfrom\s*)?['"]([^'"]+)['"]|(?:^|[^\w$])import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const SCENE_ROOT_RE = /\bnew\s+(?:THREE\.)?(?:Scene|WebGLRenderer|WebGPURenderer|OrthographicCamera|PerspectiveCamera|World|Stage|Level)\b|\bgetContext\s*\(\s*['"]2d['"]|setAnimationLoop\s*\(|\brequestAnimationFrame\s*\(/;
const LOOP_RE = /\brequestAnimationFrame\s*\(|\bsetAnimationLoop\s*\(/;
// <script type="module" src="..."> or <script src="..."> in an HTML page.
// Cache-busting queries (?v=...) and hashes are allowed and stripped.
const HTML_SCRIPT_RE = /<script\b[^>]*\bsrc\s*=\s*["']([^"'#?]+)(?:[?#][^"'>]*)?["'][^>]*>/gi;
const HTML_MODULE_RE = /<script\b[^>]*\btype\s*=\s*["']module["'][^>]*>/i;

function walk(root, dir, out, depth) {
  if (depth > 8) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const d of entries) {
    if (d.name.startsWith('.') || SKIP_DIRS.has(d.name.toLowerCase())) continue;
    const abs = path.join(dir, d.name);
    if (d.isDirectory()) walk(root, abs, out, depth + 1);
    else if (CODE_EXT.has(path.extname(d.name).toLowerCase())) out.push(abs);
  }
}

function walkHtml(root, dir, out, depth) {
  if (depth > 4) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const d of entries) {
    if (d.name.startsWith('.') || SKIP_DIRS.has(d.name.toLowerCase())) continue;
    const abs = path.join(dir, d.name);
    if (d.isDirectory()) walkHtml(root, abs, out, depth + 1);
    else if (/\.html?$/i.test(d.name)) out.push(abs);
  }
}

// Resolve a specifier relative to the importing file. Returns absolute path or null.
function resolveSpecifier(fromFile, spec) {
  if (!spec || /^(node:|https?:|data:|#)/.test(spec)) return null;
  let base;
  if (spec.startsWith('.') || spec.startsWith('/')) base = spec.startsWith('/') ? path.resolve(path.dirname(fromFile), '.' + spec) : path.resolve(path.dirname(fromFile), spec);
  else {
    // Bare specifier: only resolve `three` (and subpaths) so the graph shows
    // the real dependency without trying to index all of node_modules.
    const m = spec.match(/^(three(?:\/[^'"]*)?|@types\/three)$/);
    if (!m) return null;
    base = path.resolve(path.dirname(fromFile), 'node_modules', spec);
  }
  const candidates = [base, base + '.js', base + '.mjs', base + '.ts', base + '.tsx', base + '.jsx',
    path.join(base, 'index.js'), path.join(base, 'index.ts'), path.join(base, 'index.mjs')];
  for (const c of candidates) {
    try { if (fs.statSync(c).isFile()) return c; } catch { /* next */ }
  }
  return null;
}

function parseImports(src) {
  const out = [];
  let m;
  IMPORT_RE.lastIndex = 0;
  while ((m = IMPORT_RE.exec(src))) out.push(m[1] || m[2]);
  return out;
}

// Everything `start` reaches through static imports, including itself.
function closure(info, start) {
  const seen = new Set([start]);
  const stack = [start];
  while (stack.length) {
    const cur = stack.pop();
    for (const t of info.get(cur)?.imports || []) if (info.has(t) && !seen.has(t)) { seen.add(t); stack.push(t); }
  }
  return seen;
}

/**
 * Build the scene list for a project root.
 * @returns {{ scenes: Array<{ id, name, mode, entry, files: string[], imports: string[], via: 'html'|'graph' }>, files: number }}
 */
function discoverScenes(root) {
  const files = [];
  walk(root, root, files, 0);
  const rel = (abs) => path.relative(root, abs).split(path.sep).join('/');
  const info = new Map();
  for (const abs of files) {
    const r = rel(abs);
    // Noise never participates, not even as an import target.
    if (NOISE_FILE_RE.test(r) && !r.includes('/')) continue;
    let src = '';
    try { src = fs.readFileSync(abs, 'utf8'); } catch { /* unreadable */ }
    const imports = parseImports(src).map((s) => resolveSpecifier(abs, s)).filter(Boolean);
    const isRoot = SCENE_ROOT_RE.test(src);
    const hasLoop = LOOP_RE.test(src);
    info.set(abs, { abs, rel: r, src, imports, isRoot, hasLoop, importedBy: [] });
  }
  for (const f of info.values()) for (const t of f.imports) info.get(t)?.importedBy.push(f.abs);

  // HTML pages are the most reliable entries: follow their module scripts.
  const htmlFiles = [];
  walkHtml(root, root, htmlFiles, 0);
  const htmlEntries = []; // { html, scripts: [abs] }
  for (const h of htmlFiles) {
    let src = '';
    try { src = fs.readFileSync(h, 'utf8'); } catch { continue; }
    if (!HTML_MODULE_RE.test(src) && !/<script\b[^>]*\bsrc\s*=/i.test(src)) continue;
    const scripts = [];
    let m;
    HTML_SCRIPT_RE.lastIndex = 0;
    while ((m = HTML_SCRIPT_RE.exec(src))) {
      const s = m[1];
      if (/^(https?:|\/\/|data:)/.test(s)) continue;
      const abs = s.startsWith('/') ? path.resolve(root, '.' + s) : path.resolve(path.dirname(h), s.replace(/^\.?\//, ''));
      // Vite-style extensionless or TS sources resolve through the same table.
      const resolved = [abs, abs + '.js', abs + '.ts', abs + '.tsx', abs + '.jsx', abs + '.mjs', path.join(abs, 'index.js')].find((c) => { try { return fs.statSync(c).isFile(); } catch { return false; } });
      if (resolved) scripts.push(resolved);
    }
    if (scripts.length) htmlEntries.push({ html: h, rel: rel(h), scripts });
  }

  // Graph roots: project files nobody imports (candidates for entries).
  const imported = new Set();
  for (const f of info.values()) for (const t of f.imports) imported.add(t);
  const graphRoots = [...info.values()].filter((f) => f.importedBy.length === 0 && !imported.has(f.abs));

  const scenes = [];
  const claimed = new Set(); // files already part of a listed scene

  const emit = (entryAbs, via, htmlRel) => {
    const set = closure(info, entryAbs);
    // Only a real scene if the closure actually constructs one.
    const list0 = [...set].map((a) => info.get(a)).filter(Boolean);
    if (!list0.some((f) => f.isRoot)) return false;
    const list = list0.sort((a, b) => a.rel.localeCompare(b.rel));
    const all = list.map((f) => f.src).join('\n');
    const mode = /getContext\s*\(\s*['"]2d['"]/.test(all) && !/\bTHREE\b|WebGLRenderer|WebGPURenderer/.test(all) ? '2d' : '3d';
    const name = htmlRel ? htmlRel.replace(/\.[^.]+$/, '') : (info.get(entryAbs)?.rel || '').replace(/\.[^.]+$/, '');
    scenes.push({
      id: 'scene_' + name.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '').toLowerCase(),
      name,
      mode,
      entry: info.get(entryAbs)?.rel || rel(entryAbs),
      html: htmlRel || null,
      files: list.map((f) => f.rel),
      imports: [...new Set(list.flatMap((f) => f.imports.map((a) => info.get(a)?.rel).filter(Boolean)))],
      via
    });
    for (const f of list) claimed.add(f.abs);
    return true;
  };

  // 1. HTML entries, shallowest first (index.html at the root wins).
  for (const h of htmlEntries.sort((a, b) => a.rel.split('/').length - b.rel.split('/').length || a.rel.localeCompare(b.rel))) {
    for (const s of h.scripts) if (info.has(s) && emit(s, 'html', h.rel)) break;
  }
  // 2. Graph roots whose closure is scene-ish and is not already claimed by
  //    an HTML entry (library demos, Node-side scene builders, etc.).
  const graphRootsSorted = graphRoots
    .filter((f) => !claimed.has(f.abs) && (f.imports.length > 0 || f.isRoot))
    .sort((a, b) => a.rel.split('/').length - b.rel.split('/').length || a.rel.localeCompare(b.rel));
  for (const g of graphRootsSorted) {
    if (claimed.has(g.abs)) continue;
    emit(g.abs, 'graph', null);
  }

  return { scenes, files: files.length };
}

module.exports = { discoverScenes };
