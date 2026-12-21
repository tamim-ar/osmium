import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apiDir = path.join(root, 'apps', 'api');
const isWin = process.platform === 'win32';
const tscBin = path.join(root, 'node_modules', '.bin', isWin ? 'tsc.cmd' : 'tsc');

const build = spawn(tscBin, ['-p', 'tsconfig.build.json'], {
  cwd: apiDir,
  stdio: 'inherit',
  shell: isWin,
});

build.on('exit', (code) => {
  if (code !== 0) process.exit(code ?? 1);
  const server = spawn(process.execPath, ['--watch', 'dist/main.js'], {
    cwd: apiDir,
    stdio: 'inherit',
  });
  server.on('exit', (serverCode) => process.exit(serverCode ?? 0));
});
