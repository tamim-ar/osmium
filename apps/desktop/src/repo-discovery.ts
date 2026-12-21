import fs from 'node:fs';
import path from 'node:path';

export interface DiscoveredRepo {
  name: string;
  path: string;
  hasGitDir: boolean;
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.next',
  'dist',
  'build',
  'out',
  '.venv',
  'venv',
  '__pycache__',
  '.turbo',
  '.cache',
]);

/**
 * Safely discover local Git repositories beneath a user-selected root directory.
 * Read-only: never modifies files or runs arbitrary scripts.
 */
export function discoverLocalRepositories(rootDir: string, maxDepth = 3, maxResults = 200): DiscoveredRepo[] {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error('Selected path is not an accessible directory.');
  }

  const results: DiscoveredRepo[] = [];

  function walk(current: string, depth: number): void {
    if (results.length >= maxResults || depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }

    const hasGit = entries.some((entry) => entry.name === '.git' && (entry.isDirectory() || entry.isFile()));
    if (hasGit) {
      results.push({
        name: path.basename(current),
        path: current,
        hasGitDir: true,
      });
      return;
    }

    if (depth === maxDepth) return;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') && entry.name !== '.github') continue;
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(current, entry.name), depth + 1);
      if (results.length >= maxResults) return;
    }
  }

  walk(resolvedRoot, 0);
  return results.sort((a, b) => a.name.localeCompare(b.name));
}
