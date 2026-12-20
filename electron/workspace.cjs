// Workspace: a real directory on disk that the editor treats as the project
// root. Every file operation the renderer asks for is resolved inside this
// root and refused if it would escape. Also persists "recent workspaces".
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const MAX_RECENT = 10;
const RECENT_FILE = path.join(os.homedir(), '.loomweave', 'recent-workspaces.json');

class Workspace {
  constructor({ onChange, recentFile } = {}) {
    this.root = null;
    this.watcher = null;
    this.onChange = onChange || (() => {});
    // The self-test opens throwaway folders; it must not pollute the user's
    // recent list, so it gets its own (scratch) file.
    this.recentFile = recentFile || RECENT_FILE;
  }

  async open(dir) {
    if (typeof dir !== 'string' || !dir.trim()) throw new Error('workspace path required');
    const abs = path.resolve(dir);
    const st = await fs.promises.stat(abs).catch(() => null);
    if (!st || !st.isDirectory()) throw new Error(`not a directory: ${abs}`);
    this._stopWatch();
    this.root = abs;
    this._startWatch();
    this._pushRecent(abs);
    this.onChange(abs);
    return abs;
  }

  close() {
    this._stopWatch();
    this.root = null;
  }

  // Resolve a renderer-supplied path (absolute or relative) to a location
  // guaranteed to be inside the workspace. Throws otherwise.
  resolve(rel) {
    if (!this.root) throw new Error('no workspace open');
    // '' and '.' both mean the workspace root.
    if (rel == null || (typeof rel === 'string' && (rel === '' || rel === '.'))) return this.root;
    if (typeof rel !== 'string') throw new Error('path must be a string');
    const abs = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(this.root, rel);
    const rootWithSep = this.root.endsWith(path.sep) ? this.root : this.root + path.sep;
    if (abs !== this.root && !abs.startsWith(rootWithSep)) throw new Error(`path escapes workspace: ${rel}`);
    return abs;
  }

  rel(abs) {
    return path.relative(this.root, abs).split(path.sep).join('/');
  }

  async list(rel = '') {
    const abs = this.resolve(rel);
    const st = await fs.promises.stat(abs).catch(() => null);
    if (!st) return { exists: false, entries: [] };
    if (!st.isDirectory()) return { exists: true, isFile: true, entries: [] };
    const dirents = await fs.promises.readdir(abs, { withFileTypes: true });
    const entries = [];
    for (const d of dirents) {
      // Skip dependency/build directories that would drown the tree.
      if (this.isIgnored(d.name)) continue;
      let size = null, mtime = null;
      if (d.isFile()) {
        const s = await fs.promises.stat(path.join(abs, d.name)).catch(() => null);
        if (s) { size = s.size; mtime = s.mtimeMs; }
      }
      entries.push({ name: d.name, path: this.rel(path.join(abs, d.name)), kind: d.isDirectory() ? 'dir' : 'file', size, mtime });
    }
    entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1));
    return { exists: true, isFile: false, entries };
  }

  isIgnored(name) {
    return name.startsWith('.') || name === 'node_modules' || name === 'dist' || name === 'build' || name === '__pycache__';
  }

  async read(rel) {
    const abs = this.resolve(rel);
    const st = await fs.promises.stat(abs).catch(() => null);
    if (!st) throw new Error(`file not found: ${rel}`);
    if (st.isDirectory()) throw new Error(`is a directory: ${rel}`);
    if (st.size > 8 * 1024 * 1024) throw new Error(`file too large for editor (${(st.size / 1048576).toFixed(1)} MB)`);
    return fs.promises.readFile(abs, 'utf8');
  }

  async write(rel, content) {
    const abs = this.resolve(rel);
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    await fs.promises.writeFile(abs, String(content ?? ''), 'utf8');
    return this.rel(abs);
  }

  async create(rel) {
    const abs = this.resolve(rel);
    if (await fs.promises.stat(abs).catch(() => null)) throw new Error(`already exists: ${rel}`);
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    await fs.promises.writeFile(abs, '', 'utf8');
    return this.rel(abs);
  }

  async mkdir(rel) {
    if (typeof rel !== 'string' || !rel.trim()) throw new Error('path required');
    const abs = this.resolve(rel);
    if (abs === this.root) throw new Error('already the workspace root');
    await fs.promises.mkdir(abs, { recursive: true });
    return this.rel(abs);
  }

  async remove(rel) {
    const abs = this.resolve(rel);
    if (abs === this.root) throw new Error('cannot delete the workspace root');
    const st = await fs.promises.stat(abs).catch(() => null);
    if (!st) throw new Error(`file not found: ${rel}`);
    await fs.promises.rm(abs, { recursive: st.isDirectory(), force: false });
    return true;
  }

  async rename(rel, to) {
    const abs = this.resolve(rel);
    const absTo = this.resolve(to);
    if (abs === absTo) throw new Error(`source and target are the same: ${to}`);
    if (await fs.promises.stat(absTo).catch(() => null)) throw new Error(`already exists: ${to}`);
    if (absTo.startsWith(abs + path.sep)) throw new Error(`cannot move a folder into itself: ${to}`);
    await fs.promises.rename(abs, absTo);
    return this.rel(absTo);
  }

  // Copy a file (not directories: the explorer only offers copy on files).
  async copy(rel, to) {
    const abs = this.resolve(rel);
    const absTo = this.resolve(to);
    const st = await fs.promises.stat(abs).catch(() => null);
    if (!st) throw new Error(`file not found: ${rel}`);
    if (st.isDirectory()) throw new Error(`copying folders is not supported: ${rel}`);
    if (await fs.promises.stat(absTo).catch(() => null)) throw new Error(`already exists: ${to}`);
    await fs.promises.mkdir(path.dirname(absTo), { recursive: true });
    await fs.promises.copyFile(abs, absTo);
    return this.rel(absTo);
  }

  async stats(rel) {
    const abs = this.resolve(rel);
    const st = await fs.promises.stat(abs).catch(() => null);
    return st ? { size: st.size, mtime: st.mtimeMs, isDir: st.isDirectory() } : null;
  }

  _startWatch() {
    if (!this.root) return;
    try {
      // Recursive watch is supported on Windows and macOS; on Linux it falls
      // back to the root only, which is still correct for the top level.
      this.watcher = fs.watch(this.root, { recursive: true }, (_evt, filename) => {
        if (!filename) return;
        const rel = String(filename).split(path.sep).join('/');
        if (rel.split('/').some((seg) => this.isIgnored(seg))) return;
        this.onChange(this.root, { type: 'fs', path: rel });
      });
      this.watcher.on('error', () => this._stopWatch());
    } catch { /* watching is best-effort */ }
  }

  _stopWatch() {
    if (this.watcher) { try { this.watcher.close(); } catch {} this.watcher = null; }
  }

  recent() {
    try { return JSON.parse(fs.readFileSync(this.recentFile, 'utf8')); } catch { return []; }
  }

  _pushRecent(abs) {
    try {
      const list = this.recent().filter((p) => p !== abs);
      list.unshift(abs);
      this._writeRecent(list.slice(0, MAX_RECENT));
    } catch { /* non-fatal */ }
  }

  forgetRecent(abs) {
    // Only edits the recent list; never touches the directory itself.
    this._writeRecent(this.recent().filter((p) => p !== abs));
    return this.recent();
  }

  _writeRecent(list) {
    fs.mkdirSync(path.dirname(this.recentFile), { recursive: true });
    fs.writeFileSync(this.recentFile, JSON.stringify(list), 'utf8');
  }
}

module.exports = { Workspace };
