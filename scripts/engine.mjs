import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const engineDir = path.join(root, 'apps', 'python-engine');
const isWin = process.platform === 'win32';
const venvBin = path.join(engineDir, '.venv', isWin ? 'Scripts' : 'bin');
const pythonExe = path.join(venvBin, isWin ? 'python.exe' : 'python');

const command = process.argv[2] ?? 'dev';

function run(cmd, args, cwd = engineDir) {
  const child = spawn(cmd, args, { cwd, stdio: 'inherit', shell: false });
  child.on('exit', (code) => process.exit(code ?? 0));
  child.on('error', (err) => {
    console.error(`Failed to start ${cmd}:`, err.message);
    process.exit(1);
  });
}

if (!fs.existsSync(pythonExe)) {
  console.error(`Python venv not found at ${pythonExe}. Create it with uv sync in apps/python-engine.`);
  process.exit(1);
}

if (command === 'dev') {
  const port = process.env.OSMIUM_ENGINE_PORT || '8000';
  run(pythonExe, ['-m', 'uvicorn', 'osmium_engine.main:app', '--host', '127.0.0.1', '--port', port, '--reload']);
} else if (command === 'start') {
  const port = process.env.OSMIUM_ENGINE_PORT || '8000';
  run(pythonExe, ['-m', 'uvicorn', 'osmium_engine.main:app', '--host', '127.0.0.1', '--port', port]);
} else if (command === 'test') {
  run(pythonExe, ['-m', 'pytest', 'tests']);
} else {
  console.error(`Unknown engine command: ${command}. Expected dev, start, or test.`);
  process.exit(1);
}
