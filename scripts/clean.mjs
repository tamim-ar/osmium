import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [
  'apps/api/dist',
  'apps/web/.next',
  'apps/web/out',
  'apps/desktop/dist',
  'apps/desktop/release',
  'packages/config/dist',
  'packages/shared/dist',
  'packages/types/dist',
  'packages/utilities/dist',
  'packages/json-database/dist',
];

for (const rel of dirs) {
  const target = path.join(root, rel);
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true });
    console.log(`Removed ${rel}`);
  }
}
