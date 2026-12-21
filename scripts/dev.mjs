import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';

const procs = [];

function start(name, cmd, args, cwd = root) {
  const child = spawn(cmd, args, { cwd, stdio: 'inherit', shell: false });
  child.on('exit', (code) => {
    if (code && code !== 0) console.error(`[${name}] exited with code ${code}`);
  });
  procs.push(child);
}

function shutdown() {
  for (const proc of procs) {
    if (!proc.killed) proc.kill('SIGTERM');
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

const nextBin = path.join(root, 'apps', 'web', 'node_modules', 'next', 'dist', 'bin', 'next');

start('engine', process.execPath, [path.join(root, 'scripts', 'engine.mjs'), 'dev']);
start('api', process.execPath, [path.join(root, 'scripts', 'api-dev.mjs')]);
start('web', process.execPath, [nextBin, 'dev', '-H', '127.0.0.1', '-p', process.env.OSMIUM_WEB_PORT || '3000'], path.join(root, 'apps', 'web'));
