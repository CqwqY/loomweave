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
console.log('portable app synced');
