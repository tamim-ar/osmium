import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ensureDataLayout,
  getDataLayout,
  isLocalOrigin,
  loadRootEnv,
  parseEnvFile,
  resolveApiPort,
  resolveDataDir,
  resolveDefaultRepositoriesDir,
} from '../src';

describe('parseEnvFile', () => {
  it('parses simple, quoted, exported and commented entries', () => {
    const parsed = parseEnvFile(
      [
        '# comment',
        'A=1',
        'export B=two words',
        'C="hello # world"',
        "D='single'",
        'E=value # trailing comment',
        'invalid line',
        '',
      ].join('\n'),
    );
    expect(parsed).toEqual({ A: '1', B: 'two words', C: 'hello # world', D: 'single', E: 'value' });
  });
});

describe('resolveDataDir', () => {
  it('resolves relative OSMIUM_DATA_DIR against OSMIUM_ENV_DIR', () => {
    const dir = resolveDataDir({ OSMIUM_DATA_DIR: './local-data', OSMIUM_ENV_DIR: '/repo' } as NodeJS.ProcessEnv, 'linux');
    expect(dir).toBe(path.resolve('/repo', 'local-data'));
  });

  it('falls back to OS app data dir outside the installation folder', () => {
    const win = resolveDataDir({ LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' } as NodeJS.ProcessEnv, 'win32');
    expect(win).toBe('C:\\Users\\me\\AppData\\Local\\Osmium\\data');
    const linux = resolveDataDir({ XDG_DATA_HOME: '/home/me/.local/share' } as NodeJS.ProcessEnv, 'linux');
    expect(linux).toBe(path.join('/home/me/.local/share', 'osmium', 'data'));
  });
});

describe('resolveDefaultRepositoriesDir', () => {
  it('defaults to one directory above OSMIUM_ROOT', () => {
    const root = path.resolve(path.sep, 'MEGA', 'Programming', 'osmium');
    const dir = resolveDefaultRepositoriesDir({ OSMIUM_ROOT: root } as NodeJS.ProcessEnv);
    expect(dir).toBe(path.resolve(root, '..'));
  });

  it('prefers explicit OSMIUM_REPOS_DIR and resolves relative paths against OSMIUM_ENV_DIR', () => {
    const envDir = path.resolve(path.sep, 'work', 'osmium');
    const rel = resolveDefaultRepositoriesDir({ OSMIUM_REPOS_DIR: '../repos', OSMIUM_ENV_DIR: envDir } as NodeJS.ProcessEnv);
    expect(rel).toBe(path.resolve(envDir, '..', 'repos'));
    const abs = path.resolve(path.sep, 'custom-repos');
    expect(resolveDefaultRepositoriesDir({ OSMIUM_REPOS_DIR: abs } as NodeJS.ProcessEnv)).toBe(abs);
  });
});

describe('loadRootEnv', () => {
  it('does not override existing variables', () => {
    const env: NodeJS.ProcessEnv = { OSMIUM_TEST_EXISTING: 'keep' };
    const result = loadRootEnv(process.cwd(), { env });
    expect(result.repoRoot).toBeTruthy();
    expect(env.OSMIUM_ROOT).toBe(result.repoRoot);
  });
});

describe('misc helpers', () => {
  it('parses ports with fallback', () => {
    expect(resolveApiPort({ OSMIUM_API_PORT: '4123' } as NodeJS.ProcessEnv)).toBe(4123);
    expect(resolveApiPort({ OSMIUM_API_PORT: 'nope' } as NodeJS.ProcessEnv)).toBe(4000);
  });

  it('detects local origins', () => {
    expect(isLocalOrigin('http://localhost:3000')).toBe(true);
    expect(isLocalOrigin('http://127.0.0.1:5555')).toBe(true);
    expect(isLocalOrigin('https://evil.example.com')).toBe(false);
    expect(isLocalOrigin('file://')).toBe(false);
  });

  it('creates the complete data layout', () => {
    const layout = getDataLayout('/tmp/osmium-test-layout');
    expect(Object.keys(layout)).toEqual(
      expect.arrayContaining(['database', 'attachments', 'backups', 'temp', 'engineJobs', 'reports']),
    );
  });
});

// keep ensureDataLayout import used for type-level completeness
void ensureDataLayout;
