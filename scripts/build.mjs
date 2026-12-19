import { build } from 'esbuild';
import { readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

mkdirSync(root + 'public/vendor', { recursive: true });

// Bundle three.js once into a browser IIFE so the editor works fully offline.
await build({
  entryPoints: [root + 'src/three-entry.js'],
  bundle: true,
  format: 'iife',
  outfile: root + 'public/vendor/three.min.js',
  minify: true,
  legalComments: 'none'
});

console.log('three.js bundled -> public/vendor/three.min.js');
console.log('loomweave build prepare done, version', pkg.version);
