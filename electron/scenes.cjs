// Scenes: discover "scenes" in a real project.
//
// Rule (from the product owner): every file that *constitutes* a scene is a
// scene. If that file imports other files, they belong to the same scene.
// So a scene = an entry module + the transitive closure of what it imports.
//
// Detection is heuristic and deliberately conservative so it works on any
// Three.js / Canvas 2D project without configuration:
//   1. A file is a "scene root" when it constructs a scene-ish object:
//      new THREE.Scene / new Scene / new WebGLRenderer / getContext('2d') /
//      a class named *Scene / *World / *Stage / *Level, or it mounts to DOM
//      via appendChild(...canvas) and starts a loop (requestAnimationFrame /
//      setAnimationLoop).
//   2. Files that only import and never construct anything (index.html
//      scripts, main.ts glue) are "entries": they are listed as a scene named
//      after the entry and group every scene root they reach.
//   3. Import graph edges come from static `import ... from '...'`,
//      `import('...')` and `export ... from '...'` with extensionless
//      resolution (.js/.mjs/.ts/.tsx/.jsx/index.*).
const fs = require('node:fs');
const path = require('node:path');

const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', 'out', 'coverage', '.cache', 'release']);
const IMPORT_RE = /(?:^|[^\w$])(?:import|export)\s*(?:[\s\S]*?\sfrom\s*)?['"]([^'"]+)['"]|(?:^|[^\w$])import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const SCENE_ROOT_RE = /\bnew\s+(?:THREE\.)?(?:Scene|WebGLRenderer|WebGPURenderer|OrthographicCamera|PerspectiveCamera|World|Stage|Level)\b|\bgetContext\s*\(\s*['"]2d['"]|setAnimationLoop\s*\(|\brequestAnimationFrame\s*\(/;
const LOOP_RE = /\brequestAnimationFrame\s*\(|\bsetAnimationLoop\s*\(/;

function walk(root, dir, out, depth) {
  if (depth > 8) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const d of entries) {
    if (d.name.startsWith('.') || SKIP_DIRS.has(d.name)) continue;
    const abs = path.join(dir, d.name);
    if (d.isDirectory()) walk(root, abs, out, depth + 1);
    else if (CODE_EXT.has(path.extname(d.name).toLowerCase())) out.push(abs);
  }
}

// Resolve a specifier relative to the importing file. Returns absolute path or null.
function resolveSpecifier(fromFile, spec) {
  if (!spec || /^(node:|https?:|data:|#)/.test(spec)) return null;
  let base;
  if (spec.startsWith('.')) base = path.resolve(path.dirname(fromFile), spec);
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

/**
 * Build the scene list for a project root.
 * @returns {{ scenes: Array<{ id, name, mode, entry, files: string[], imports: string[] }>, files: number }}
 */
function discoverScenes(root) {
  const files = [];
  walk(root, root, files, 0);
  const rel = (abs) => path.relative(root, abs).split(path.sep).join('/');
  const info = new Map();
  for (const abs of files) {
    let src = '';
    try { src = fs.readFileSync(abs, 'utf8'); } catch { /* unreadable */ }
    const imports = parseImports(src).map((s) => resolveSpecifier(abs, s)).filter(Boolean);
    const isRoot = SCENE_ROOT_RE.test(src);
    const hasLoop = LOOP_RE.test(src);
    info.set(abs, { abs, rel: rel(abs), src, imports, isRoot, hasLoop, importedBy: [] });
  }
  for (const f of info.values()) for (const t of f.imports) info.get(t)?.importedBy.push(f.abs);

  // Scene roots, in a stable order: shallow paths first, then alphabetical.
  const roots = [...info.values()].filter((f) => f.isRoot).sort((a, b) => a.rel.split('/').length - b.rel.split('/').length || a.rel.localeCompare(b.rel));

  // Group roots that are reachable from one another (A imports B and both are
  // roots) into one scene so a scene split across files is not double-listed.
  const seen = new Set();
  const groups = [];
  for (const r of roots) {
    if (seen.has(r.abs)) continue;
    // Union: everything transitively imported by r, plus anything that
    // imports r (its glue/entry), bounded to the project.
    const group = new Set([r.abs]);
    const stack = [r.abs];
    while (stack.length) {
      const cur = stack.pop();
      for (const t of info.get(cur)?.imports || []) if (info.has(t) && !group.has(t)) { group.add(t); stack.push(t); }
      for (const b of info.get(cur)?.importedBy || []) if (info.has(b) && !group.has(b) && info.get(b).isRoot) { group.add(b); stack.push(b); }
    }
    for (const g of group) seen.add(g);
    groups.push({ root: r, files: group });
  }

  const scenes = groups.map(({ root: r, files: set }) => {
    const list = [...set].map((a) => info.get(a)).filter(Boolean).sort((a, b) => a.rel.localeCompare(b.rel));
    // Mode: 3D if the closure touches three/WebGL; 2D if it touches a 2d context.
    const all = list.map((f) => f.src).join('\n');
    const mode = /getContext\s*\(\s*['"]2d['"]/.test(all) && !/\bTHREE\b|WebGLRenderer|WebGPURenderer/.test(all) ? '2d' : '3d';
    // The entry is the file in the group that is not imported by any other
    // file in the group (the glue). Fall back to the root itself.
    const inGroup = new Set(list.map((f) => f.rel));
    const entry = list.find((f) => !f.importedBy.some((b) => inGroup.has(info.get(b)?.rel))) || r;
    return {
      id: 'scene_' + r.rel.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '').toLowerCase(),
      name: entry.rel.replace(/\.[^.]+$/, '').split('/').pop(),
      mode,
      entry: entry.rel,
      root: r.rel,
      files: list.map((f) => f.rel),
      imports: [...new Set(list.flatMap((f) => f.imports.map((a) => info.get(a)?.rel).filter(Boolean)))]
    };
  });
  return { scenes, files: files.length };
}

module.exports = { discoverScenes };
