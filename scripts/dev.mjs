import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Dev mode: skip bundling, launch electron directly.
const electron = fileURLToPath(new URL('../node_modules/electron/cli.js', import.meta.url));
const child = spawn(process.execPath, [electron, '.'], { stdio: 'inherit', shell: process.platform === 'win32' });
child.on('exit', (code) => process.exit(code ?? 0));
