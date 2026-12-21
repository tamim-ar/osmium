import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';

function run(cmd, args, cwd = root) {
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: isWin });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

console.log('Installing workspace dependencies with pnpm...');
run(isWin ? 'pnpm.cmd' : 'pnpm', ['install']);

console.log('Building shared packages and apps...');
run(isWin ? 'pnpm.cmd' : 'pnpm', ['build']);

const engineVenv = path.join(root, 'apps', 'python-engine', '.venv');
if (!fs.existsSync(engineVenv)) {
  console.log('Python engine venv not found. Run `uv sync` inside apps/python-engine.');
} else {
  console.log('Python engine venv is ready.');
}

console.log('OSMIUM setup complete.');
