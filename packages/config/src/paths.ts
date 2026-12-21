import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Default localhost ports used by the OSMIUM processes. */
export const DEFAULT_API_PORT = 4000;
export const DEFAULT_ENGINE_PORT = 8000;
export const DEFAULT_WEB_PORT = 3000;
export const DEFAULT_ENGINE_URL = 'http://127.0.0.1:8000';
export const DEFAULT_WEB_ORIGIN = 'http://localhost:3000';
export const APP_NAME = 'Osmium';

/**
 * Parse a dotenv-style file. Supports `KEY=value`, `export KEY=value`, comments,
 * quoted values and `#` comments after unquoted values. Intentionally small and predictable.
 */
export function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1] as string;
    let value = (match[2] ?? '').trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\"/g, '"');
      }
    } else {
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    result[key] = value;
  }
  return result;
}

/** Walk up from `startDir` until a directory containing `pnpm-workspace.yaml` is found. */
export function findRepoRoot(startDir: string = process.cwd()): string | null {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 12; depth += 1) {
    if (fs.existsSync(path.join(current, 'pnpm-workspace.yaml'))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export interface LoadRootEnvResult {
  repoRoot: string;
  envFiles: string[];
  loadedKeys: string[];
}

/**
 * Load the repository-root `.env` file (if present) into `process.env` without overriding
 * variables that are already defined. Also records `OSMIUM_ROOT` and `OSMIUM_ENV_DIR` so that
 * relative paths such as `OSMIUM_DATA_DIR=./local-data` resolve against the env file location.
 */
export function loadRootEnv(
  startDir: string = process.cwd(),
  options: { env?: NodeJS.ProcessEnv; override?: boolean; silent?: boolean } = {},
): LoadRootEnvResult {
  const env = options.env ?? process.env;
  const repoRoot = findRepoRoot(startDir) ?? path.resolve(startDir);
  const envPath = path.join(repoRoot, '.env');
  const loadedKeys: string[] = [];
  const envFiles: string[] = [];
  if (fs.existsSync(envPath)) {
    const parsed = parseEnvFile(fs.readFileSync(envPath, 'utf8'));
    for (const [key, value] of Object.entries(parsed)) {
      if (options.override || env[key] === undefined) {
        env[key] = value;
        loadedKeys.push(key);
      }
    }
    envFiles.push(envPath);
  }
  env.OSMIUM_ROOT = env.OSMIUM_ROOT ?? repoRoot;
  env.OSMIUM_ENV_DIR = env.OSMIUM_ENV_DIR ?? repoRoot;
  return { repoRoot, envFiles, loadedKeys };
}

/** Platform-specific user data directory, kept outside the application install directory. */
export function getPlatformAppDataDir(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || env.APPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, APP_NAME, 'data');
  }
  if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', APP_NAME, 'data');
  }
  const base = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'osmium', 'data');
}

/**
 * Resolve the OSMIUM data directory.
 * 1. `OSMIUM_DATA_DIR` (relative paths resolve against `OSMIUM_ENV_DIR` / `OSMIUM_ROOT` / cwd)
 * 2. OS user data directory (outside the installation folder).
 */
export function resolveDataDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const configured = env.OSMIUM_DATA_DIR?.trim();
  if (configured) {
    if (path.isAbsolute(configured)) return path.normalize(configured);
    const base = env.OSMIUM_ENV_DIR || env.OSMIUM_ROOT || process.cwd();
    return path.resolve(base, configured);
  }
  return getPlatformAppDataDir(platform, env);
}

/**
 * Resolve the default parent folder where local repositories live.
 * 1. `OSMIUM_REPOS_DIR` (relative paths resolve against `OSMIUM_ENV_DIR` / `OSMIUM_ROOT` / cwd)
 * 2. One directory above the OSMIUM repository root (`<repoRoot>/..`).
 */
export function resolveDefaultRepositoriesDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.OSMIUM_REPOS_DIR?.trim();
  if (configured) {
    if (path.isAbsolute(configured)) return path.normalize(configured);
    const base = env.OSMIUM_ENV_DIR || env.OSMIUM_ROOT || process.cwd();
    return path.resolve(base, configured);
  }
  const repoRoot = env.OSMIUM_ROOT || findRepoRoot(process.cwd()) || process.cwd();
  return path.resolve(repoRoot, '..');
}

export interface DataLayout {
  root: string;
  database: string;
  projects: string;
  repositories: string;
  testResults: string;
  screenshots: string;
  videos: string;
  logs: string;
  reports: string;
  attachments: string;
  backups: string;
  databaseBackups: string;
  settings: string;
  temp: string;
  engineJobs: string;
}

export function getDataLayout(dataDir: string): DataLayout {
  const root = path.resolve(dataDir);
  return {
    root,
    database: path.join(root, 'database'),
    projects: path.join(root, 'projects'),
    repositories: path.join(root, 'repositories'),
    testResults: path.join(root, 'test-results'),
    screenshots: path.join(root, 'screenshots'),
    videos: path.join(root, 'videos'),
    logs: path.join(root, 'logs'),
    reports: path.join(root, 'reports'),
    attachments: path.join(root, 'attachments'),
    backups: path.join(root, 'backups'),
    databaseBackups: path.join(root, 'backups', 'database'),
    settings: path.join(root, 'settings'),
    temp: path.join(root, 'temp'),
    engineJobs: path.join(root, 'test-results', 'engine'),
  };
}

/** Create every directory of the local data layout. Idempotent. */
export function ensureDataLayout(dataDir: string): DataLayout {
  const layout = getDataLayout(dataDir);
  for (const dir of Object.values(layout)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return layout;
}

export function parsePort(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return fallback;
  return parsed;
}

export function resolveApiPort(env: NodeJS.ProcessEnv = process.env): number {
  return parsePort(env.OSMIUM_API_PORT, DEFAULT_API_PORT);
}

export function resolveEnginePort(env: NodeJS.ProcessEnv = process.env): number {
  return parsePort(env.OSMIUM_ENGINE_PORT, DEFAULT_ENGINE_PORT);
}

export function resolveWebPort(env: NodeJS.ProcessEnv = process.env): number {
  return parsePort(env.OSMIUM_WEB_PORT, DEFAULT_WEB_PORT);
}

export function resolveEngineUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.OSMIUM_ENGINE_URL || DEFAULT_ENGINE_URL).replace(/\/+$/, '');
}

export function resolveApiUrl(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OSMIUM_API_URL) return env.OSMIUM_API_URL.replace(/\/+$/, '');
  return `http://127.0.0.1:${resolveApiPort(env)}`;
}

/** True when an origin points at the local machine (localhost / 127.0.0.1 / [::1]). */
export function isLocalOrigin(origin: string | undefined | null): boolean {
  if (!origin || origin === 'null') return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}
