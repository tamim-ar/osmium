import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const enginePython = path.join(root, 'apps', 'python-engine', '.venv', isWin ? 'Scripts' : 'bin', isWin ? 'python.exe' : 'python');

const checks = [
  ['Node.js', () => process.version],
  ['pnpm', () => execSync('pnpm --version', { encoding: 'utf8' }).trim()],
  ['Python engine venv', () => (fs.existsSync(enginePython) ? `present (${enginePython})` : 'MISSING')],
  ['API entrypoint', () => (fs.existsSync(path.join(root, 'apps/api/src/main.ts')) ? 'present' : 'MISSING')],
  ['Web app', () => (fs.existsSync(path.join(root, 'apps/web/package.json')) ? 'present' : 'not yet created')],
  ['Desktop app', () => (fs.existsSync(path.join(root, 'apps/desktop/package.json')) ? 'present' : 'not yet created')],
];

for (const [label, fn] of checks) {
  try {
    console.log(`[OK] ${label}: ${fn()}`);
  } catch (err) {
    console.log(`[WARN] ${label}: ${err.message}`);
  }
}
