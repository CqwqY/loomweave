// Sync source into the hand-assembled portable app (dist/LoomWeave-portable/
// resources/app is a plain folder, not an asar). Run after editing anything
// under electron/, mcp/, src/, public/ or examples/.
import { cpSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const app = root + 'dist/LoomWeave-portable/resources/app';
if (!existsSync(app)) {
  console.error('portable app not found at', app);
  process.exit(1);
}
for (const dir of ['electron', 'mcp', 'src', 'public', 'examples']) {
  const from = root + dir;
  const to = app + '/' + dir;
  if (!existsSync(from)) continue;
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true });
  console.log('synced', dir);
}
cpSync(root + 'package.json', app + '/package.json');
// The live preview serves the ES module build of three to linked projects.
// The portable app has no node_modules, so ship the two files it needs.
const threeSrc = root + 'node_modules/three';
if (existsSync(threeSrc)) {
  const dst = app + '/vendor-three/node_modules/three';
  rmSync(dst, { recursive: true, force: true });
  mkdirSync(dst + '/build', { recursive: true });
  cpSync(threeSrc + '/build/three.module.js', dst + '/build/three.module.js');
  cpSync(threeSrc + '/build/three.core.js', dst + '/build/three.core.js');
  if (existsSync(threeSrc + '/examples/jsm')) cpSync(threeSrc + '/examples/jsm', dst + '/examples/jsm', { recursive: true });
  if (existsSync(threeSrc + '/package.json')) cpSync(threeSrc + '/package.json', dst + '/package.json');
  console.log('synced vendor-three');
}
console.log('portable app synced');
