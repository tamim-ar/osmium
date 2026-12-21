import { Injectable } from '@nestjs/common';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError, ErrorCodes, errorMessage } from '@osmium/shared';
import type {
  CreateBranchInput,
  GitBranch,
  GitCommit,
  GitDiff,
  GitFileChange,
  GitFileStatus,
  GitOperation,
  GitRemote,
  GitStatus,
  LocalCommit,
  LocalMapping,
} from '@osmium/types';
import { isSafeRelativePath } from '../common/helpers';

export interface GitExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

export interface GitExecOptions {
  timeoutMs?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_GIT_TIMEOUT = 30_000;
const CLONE_GIT_TIMEOUT = 180_000;
const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;
const MAX_DIFF_CHARS = 200_000;

/** Run a git command without a shell, with prompts disabled. Never throws on non-zero exit. */
export function runGit(cwd: string, args: string[], options: GitExecOptions = {}): Promise<GitExecResult> {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      args,
      {
        cwd,
        timeout: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT,
        maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
        windowsHide: true,
        encoding: 'utf8',
        env: {
          ...process.env,
          ...(options.env ?? {}),
          GIT_TERMINAL_PROMPT: '0',
          GIT_ASKPASS: '',
          SSH_ASKPASS: '',
          GCM_INTERACTIVE: 'never',
          GIT_OPTIONAL_LOCKS: '1',
          LC_ALL: 'C',
        },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0, timedOut: false });
          return;
        }
        const err = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string | null };
        if (err.code === 'ENOENT') {
          resolve({ ok: false, stdout: '', stderr: 'git executable was not found on PATH.', exitCode: null, timedOut: false });
          return;
        }
        const timedOut = err.killed === true || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT';
        resolve({
          ok: false,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode: typeof err.code === 'number' ? err.code : null,
          timedOut,
        });
      },
    );
    child.stdin?.end();
  });
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
}

/** Convert a failed git execution into a descriptive AppError. */
export function gitError(result: GitExecResult, action: string): AppError {
  const output = `${result.stderr}\n${result.stdout}`.trim();
  const summary = firstLine(result.stderr) || firstLine(result.stdout) || 'git command failed';
  if (result.timedOut) {
    return new AppError(`Git ${action} timed out.`, { code: ErrorCodes.GIT_TIMEOUT, status: 504, details: { action } });
  }
  if (/would be overwritten by checkout|Your local changes .* would be|Please commit your changes or stash them|cannot switch branch|You have unstaged changes|your local changes/i.test(output)) {
    return new AppError('Your uncommitted changes would be overwritten. OSMIUM never discards uncommitted changes — commit them first.', {
      code: ErrorCodes.GIT_DIRTY_WORKING_TREE,
      status: 409,
      details: { output: output.slice(0, 4000) },
    });
  }
  if (/could not read Username|Authentication failed|terminal prompts disabled|Permission denied|Access denied|repository .* not found|Host key verification failed|Could not resolve host|unable to access/i.test(output)) {
    return new AppError(`Git ${action} failed: authentication or network problem with the remote. Configure git credentials for your remote host and try again.`, {
      code: ErrorCodes.GIT_AUTH_FAILED,
      status: 502,
      details: { summary, output: output.slice(0, 4000) },
    });
  }
  if (/CONFLICT|Automatic merge failed|fix conflicts|needs merge/i.test(output)) {
    return new AppError(`Git ${action} stopped with conflicts. Resolve them manually; OSMIUM does not discard changes.`, {
      code: ErrorCodes.GIT_CONFLICT,
      status: 409,
      details: { summary, output: output.slice(0, 4000) },
    });
  }
  return new AppError(`Git ${action} failed: ${summary}`, {
    code: ErrorCodes.GIT_COMMAND_FAILED,
    status: 409,
    details: { exitCode: result.exitCode, output: output.slice(0, 4000) },
  });
}

function mapStatusCode(code: string): GitFileStatus {
  switch (code) {
    case 'A':
      return 'added';
    case 'M':
      return 'modified';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'T':
      return 'typechange';
    case 'U':
      return 'conflicted';
    default:
      return 'unknown';
  }
}

interface ParsedStatusHeader {
  branch: string | null;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
}

/** Parse the `##` header produced by `git status --porcelain=v1 -z --branch`. */
export function parseStatusHeader(header: string): ParsedStatusHeader {
  const text = header.replace(/^##\s*/, '').trim();
  if (text === 'HEAD (no branch)' || text.startsWith('HEAD (no branch)')) {
    return { branch: null, detached: true, upstream: null, ahead: 0, behind: 0 };
  }
  let rest = text;
  let unborn = false;
  if (rest.startsWith('No commits yet on ')) {
    rest = rest.slice('No commits yet on '.length);
    unborn = true;
  } else if (rest.startsWith('Initial commit on ')) {
    rest = rest.slice('Initial commit on '.length);
    unborn = true;
  }
  let trackInfo: string | null = null;
  const bracket = rest.lastIndexOf(' [');
  if (bracket >= 0 && rest.endsWith(']')) {
    trackInfo = rest.slice(bracket + 2, -1);
    rest = rest.slice(0, bracket);
  }
  let branch: string | null = rest;
  let upstream: string | null = null;
  const dots = rest.indexOf('...');
  if (dots >= 0) {
    branch = rest.slice(0, dots);
    upstream = rest.slice(dots + 3);
  }
  let ahead = 0;
  let behind = 0;
  let gone = false;
  if (trackInfo) {
    if (/gone/i.test(trackInfo)) gone = true;
    const aheadMatch = /ahead (\d+)/.exec(trackInfo);
    const behindMatch = /behind (\d+)/.exec(trackInfo);
    if (aheadMatch) ahead = Number.parseInt(aheadMatch[1] as string, 10);
    if (behindMatch) behind = Number.parseInt(behindMatch[1] as string, 10);
  }
  if (unborn) return { branch, detached: false, upstream: null, ahead: 0, behind: 0 };
  return { branch: branch || null, detached: false, upstream: gone ? null : upstream, ahead, behind };
}

/** Parse `git status --porcelain=v1 -z --untracked-files=all --branch` output. */
export function parsePorcelainStatusZ(output: string): {
  header: ParsedStatusHeader;
  staged: GitFileChange[];
  modified: GitFileChange[];
  untracked: string[];
  conflicted: string[];
} {
  const tokens = output.split('\0');
  let header: ParsedStatusHeader = { branch: null, detached: false, upstream: null, ahead: 0, behind: 0 };
  const staged: GitFileChange[] = [];
  const modified: GitFileChange[] = [];
  const untracked: string[] = [];
  const conflicted: string[] = [];
  const unmerged = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
  let start = 0;
  if (tokens.length > 0 && (tokens[0] as string).startsWith('## ')) {
    header = parseStatusHeader(tokens[0] as string);
    start = 1;
  }
  for (let i = start; i < tokens.length; i += 1) {
    const token = tokens[i] as string;
    if (!token) continue;
    if (token.length < 3) continue;
    const x = token[0] as string;
    const y = token[1] as string;
    const filePath = token.slice(3);
    const code = x + y;
    if (code === '??') {
      untracked.push(filePath);
      continue;
    }
    if (code === '!!') continue;
    let oldPath: string | null = null;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const next = tokens[i + 1];
      if (next !== undefined) {
        oldPath = next;
        i += 1;
      }
    }
    if (unmerged.has(code)) {
      conflicted.push(filePath);
      continue;
    }
    if (x !== ' ' && x !== '?') {
      staged.push({ path: filePath, oldPath, status: mapStatusCode(x), staged: true, additions: null, deletions: null });
    }
    if (y !== ' ' && y !== '?') {
      modified.push({ path: filePath, oldPath: null, status: mapStatusCode(y), staged: false, additions: null, deletions: null });
    }
  }
  return { header, staged, modified, untracked, conflicted };
}

/** Parse `git for-each-ref` output using the US (0x1f) field separator. */
export function parseRefs(output: string, currentBranch: string | null, ahead: number, behind: number): GitBranch[] {
  const branches: GitBranch[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [shortName = '', fullName = '', sha = '', upstream = '', subject = '', date = ''] = line.split('\x1f');
    const remote = fullName.startsWith('refs/remotes/');
    if (remote && shortName.endsWith('/HEAD')) continue;
    const name = remote ? shortName.replace(/^[^/]+\//, '') : shortName;
    const current = !remote && shortName === currentBranch;
    branches.push({
      name,
      current,
      remote,
      upstream: upstream || null,
      sha,
      subject: subject || null,
      date: date || null,
      ahead: current ? ahead : null,
      behind: current ? behind : null,
    });
  }
  // Local branches first, current branch on top.
  return branches.sort((a, b) => {
    if (a.remote !== b.remote) return a.remote ? 1 : -1;
    if (a.current !== b.current) return a.current ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** Parse `git log` output using the US separator. */
export function parseCommitLog(output: string): GitCommit[] {
  const commits: GitCommit[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [sha = '', shortSha = '', subject = '', author = '', email = '', date = '', parents = '', refs = ''] = line.split('\x1f');
    commits.push({
      sha,
      shortSha,
      message: subject,
      subject,
      author,
      authorEmail: email || null,
      date,
      parents: parents ? parents.split(' ').filter(Boolean) : [],
      refs: refs
        ? refs
            .split(',')
            .map((ref) => ref.trim().replace(/^HEAD -> /, ''))
            .filter(Boolean)
        : [],
    });
  }
  return commits;
}

/** Parse a single `git log -1` US-separated line into a LocalCommit. */
export function parseLocalCommit(line: string): LocalCommit | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const [sha = '', subject = '', author = '', date = ''] = trimmed.split('\x1f');
  if (!sha) return null;
  return { sha, message: subject, author, date };
}

@Injectable()
export class GitService {
  /** Check that `dir` exists and is inside a git work tree; returns the repository toplevel. */
  async resolveRepositoryRoot(dir: string): Promise<string> {
    const resolved = path.resolve(dir);
    let stat;
    try {
      stat = await fs.stat(resolved);
    } catch {
      throw new AppError(`Path '${dir}' does not exist or is not accessible.`, { code: ErrorCodes.GIT_NOT_A_REPOSITORY, status: 400 });
    }
    if (!stat.isDirectory()) {
      throw new AppError(`Path '${dir}' is not a directory.`, { code: ErrorCodes.GIT_NOT_A_REPOSITORY, status: 400 });
    }
    const result = await runGit(resolved, ['rev-parse', '--show-toplevel'], { timeoutMs: 15_000 });
    if (!result.ok) {
      throw new AppError(`'${dir}' is not a git repository.`, { code: ErrorCodes.GIT_NOT_A_REPOSITORY, status: 400, details: { output: result.stderr.slice(0, 500) } });
    }
    const top = result.stdout.trim();
    if (!top) throw new AppError(`'${dir}' is not a git repository.`, { code: ErrorCodes.GIT_NOT_A_REPOSITORY, status: 400 });
    return path.resolve(top);
  }

  async isGitAvailable(): Promise<boolean> {
    const result = await runGit(process.cwd(), ['--version'], { timeoutMs: 5000 });
    return result.ok;
  }

  /**
   * Clone a GitHub HTTPS repository into `targetDir` without embedding credentials
   * in argv or writing them to `.git/config`. Uses GIT_CONFIG_* env vars when a token is provided.
   */
  async clone(cloneUrl: string, targetDir: string, options: { authToken?: string | null; timeoutMs?: number } = {}): Promise<void> {
    const resolvedTarget = path.resolve(targetDir);
    const parentDir = path.dirname(resolvedTarget);
    let parsed: URL;
    try {
      parsed = new URL(cloneUrl);
    } catch {
      throw AppError.validation('Invalid repository clone URL.');
    }
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') {
      throw AppError.validation('Only https://github.com repository clone URLs are supported.');
    }
    await fs.mkdir(parentDir, { recursive: true });
    const extraEnv: NodeJS.ProcessEnv = {};
    const token = options.authToken?.trim() || null;
    if (token) {
      const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
      extraEnv.GIT_CONFIG_COUNT = '1';
      extraEnv.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
      extraEnv.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`;
    }
    const result = await runGit(parentDir, ['clone', '--', cloneUrl, resolvedTarget], {
      timeoutMs: options.timeoutMs ?? CLONE_GIT_TIMEOUT,
      env: extraEnv,
    });
    if (!result.ok) {
      // Redact token if git echoed anything unexpected
      const redact = (s: string) => (token ? s.split(token).join('[REDACTED]') : s);
      throw gitError({ ...result, stdout: redact(result.stdout), stderr: redact(result.stderr) }, 'clone');
    }
  }

  /** Read git status for a mapped repository path. */
  async status(repoPath: string): Promise<GitStatus> {
    const resolved = path.resolve(repoPath);
    const statusResult = await runGit(resolved, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--branch']);
    if (!statusResult.ok) {
      if (/not a git repository/i.test(statusResult.stderr)) {
        throw new AppError(`'${repoPath}' is not a git repository.`, { code: ErrorCodes.GIT_NOT_A_REPOSITORY, status: 400 });
      }
      throw gitError(statusResult, 'status');
    }
    const parsed = parsePorcelainStatusZ(statusResult.stdout);
    const header = parsed.header;

    const headResult = await runGit(resolved, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    const headSha = headResult.ok ? headResult.stdout.trim() || null : null;

    let lastCommit: LocalCommit | null = null;
    if (headSha) {
      const logResult = await runGit(resolved, ['log', '-1', '--format=%H%x1f%s%x1f%an%x1f%aI']);
      if (logResult.ok) lastCommit = parseLocalCommit(logResult.stdout);
    }

    const op = await this.detectOperation(resolved);
    const clean = parsed.staged.length === 0 && parsed.modified.length === 0 && parsed.untracked.length === 0 && parsed.conflicted.length === 0;
    return {
      path: resolved,
      branch: header.branch,
      detached: header.detached,
      upstream: header.upstream,
      ahead: header.ahead,
      behind: header.behind,
      staged: parsed.staged,
      modified: parsed.modified,
      untracked: parsed.untracked,
      conflicted: parsed.conflicted,
      clean,
      dirty: !clean,
      operationInProgress: op,
      headSha,
      lastCommit,
      scannedAt: new Date().toISOString(),
    };
  }

  async detectOperation(repoPath: string): Promise<GitOperation | null> {
    const result = await runGit(repoPath, [
      'rev-parse',
      '--git-path',
      'MERGE_HEAD',
      '--git-path',
      'rebase-merge',
      '--git-path',
      'rebase-apply',
      '--git-path',
      'CHERRY_PICK_HEAD',
      '--git-path',
      'REVERT_HEAD',
      '--git-path',
      'BISECT_LOG',
    ]);
    if (!result.ok) return null;
    const paths = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const markers: Array<[GitOperation, number[]]> = [
      ['merge', [0]],
      ['rebase', [1, 2]],
      ['cherry-pick', [3]],
      ['revert', [4]],
      ['bisect', [5]],
    ];
    const exists = await Promise.all(paths.map((p) => fs.access(path.resolve(repoPath, p)).then(() => true).catch(() => false)));
    for (const [operation, indexes] of markers) {
      if (indexes.some((index) => exists[index])) return operation;
    }
    return null;
  }

  async branches(repoPath: string): Promise<GitBranch[]> {
    const resolved = path.resolve(repoPath);
    const status = await this.status(resolved);
    const result = await runGit(resolved, [
      'for-each-ref',
      '--format=%(refname:short)%x1f%(refname)%x1f%(objectname:short)%x1f%(upstream:short)%x1f%(contents:subject)%x1f%(committerdate:iso-strict)',
      'refs/heads',
      'refs/remotes',
    ]);
    if (!result.ok) throw gitError(result, 'branch list');
    return parseRefs(result.stdout, status.branch, status.ahead, status.behind);
  }

  async commits(repoPath: string, limit = 20): Promise<GitCommit[]> {
    const resolved = path.resolve(repoPath);
    const count = Math.min(200, Math.max(1, limit));
    const result = await runGit(resolved, ['log', `-n`, String(count), '--format=%H%x1f%h%x1f%s%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%D']);
    if (!result.ok) {
      if (/does not have any commits yet|unknown revision|bad default revision/i.test(result.stderr)) return [];
      throw gitError(result, 'log');
    }
    return parseCommitLog(result.stdout);
  }

  async remotes(repoPath: string): Promise<GitRemote[]> {
    const result = await runGit(path.resolve(repoPath), ['remote', '-v']);
    if (!result.ok) throw gitError(result, 'remote list');
    const seen = new Map<string, string>();
    for (const line of result.stdout.split(/\r?\n/)) {
      const match = /^(\S+)\s+(\S+)/.exec(line.trim());
      if (match && !seen.has(match[1] as string)) seen.set(match[1] as string, String(match[2]).replace(/ \(fetch\)$/, ''));
    }
    return [...seen.entries()].map(([name, url]) => ({ name, url }));
  }

  async remoteUrl(repoPath: string, remote = 'origin'): Promise<string | null> {
    const result = await runGit(path.resolve(repoPath), ['remote', 'get-url', remote]);
    if (result.ok) return result.stdout.trim() || null;
    if (/detected dubious ownership/i.test(result.stderr)) {
      return this.readOriginFromGitConfig(repoPath, remote);
    }
    return null;
  }

  /** Read a remote URL directly from `.git/config` when git refuses due to dubious ownership. */
  async readOriginFromGitConfig(repoPath: string, remote = 'origin'): Promise<string | null> {
    try {
      const configPath = path.join(path.resolve(repoPath), '.git', 'config');
      const content = await fs.readFile(configPath, 'utf8');
      let inSection = false;
      const targetHeader = `[remote "${remote}"]`;
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.startsWith('[')) {
          inSection = line.toLowerCase() === targetHeader.toLowerCase();
          continue;
        }
        if (inSection) {
          const match = /^url\s*=\s*(.+)$/i.exec(line);
          if (match) return (match[1] ?? '').trim() || null;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Add a specific repository folder to git's global `safe.directory` list only when git
   * reports a `dubious ownership` error for that exact path. Never uses `*`.
   */
  async ensureSafeDirectory(repoPath: string): Promise<boolean> {
    const resolved = path.resolve(repoPath);
    const check = await runGit(resolved, ['rev-parse', '--show-toplevel'], { timeoutMs: 10_000 });
    if (check.ok) return false;
    if (!/detected dubious ownership/i.test(`${check.stderr}\n${check.stdout}`)) return false;
    const posixPath = resolved.replace(/\\/g, '/');
    const existing = await runGit(process.cwd(), ['config', '--global', '--get-all', 'safe.directory'], { timeoutMs: 10_000 });
    const alreadyListed = existing.ok && existing.stdout.split(/\r?\n/).some((line) => line.trim().toLowerCase() === posixPath.toLowerCase());
    if (alreadyListed) return false;
    const add = await runGit(process.cwd(), ['config', '--global', '--add', 'safe.directory', posixPath], { timeoutMs: 10_000 });
    return add.ok;
  }

  async diff(repoPath: string, options: { file?: string; staged?: boolean } = {}): Promise<GitDiff> {
    const resolved = path.resolve(repoPath);
    const args = ['diff', '--no-color', '--no-ext-diff'];
    if (options.staged) args.push('--cached');
    if (options.file) {
      if (!isSafeRelativePath(options.file)) throw AppError.validation('Invalid file path for diff.');
      args.push('--', options.file);
    }
    const result = await runGit(resolved, args);
    if (!result.ok) throw gitError(result, 'diff');
    const patch = result.stdout;
    const truncated = patch.length > MAX_DIFF_CHARS;
    return {
      file: options.file ?? null,
      staged: Boolean(options.staged),
      patch: truncated ? `${patch.slice(0, MAX_DIFF_CHARS)}\n…[diff truncated]` : patch,
      truncated,
    };
  }

  private async validateBranchName(repoPath: string, name: string): Promise<void> {
    if (!name || name.length > 200 || name.startsWith('-') || /[\s~^:?*[\\]|\.\.|@\{|\/\/|\.lock$|^\/|\/$|\.$/.test(name)) {
      throw AppError.validation('Invalid branch name.');
    }
    const result = await runGit(repoPath, ['check-ref-format', '--branch', name]);
    if (!result.ok || result.stdout.trim() !== name) throw AppError.validation(`Invalid branch name '${name}'.`);
  }

  async createBranch(repoPath: string, input: CreateBranchInput): Promise<{ status: GitStatus; branch: GitBranch[] }> {
    const resolved = path.resolve(repoPath);
    await this.validateBranchName(resolved, input.name);
    const args = ['branch', '--', input.name];
    if (input.startPoint) {
      if (input.startPoint.startsWith('-')) throw AppError.validation('Invalid branch start point.');
      args.push(input.startPoint);
    }
    const created = await runGit(resolved, args);
    if (!created.ok) throw gitError(created, 'branch create');
    if (input.checkout) {
      const checkout = await runGit(resolved, ['checkout', input.name]);
      if (!checkout.ok) throw gitError(checkout, 'checkout');
    }
    const status = await this.status(resolved);
    return { status, branch: await this.branches(resolved) };
  }

  async checkout(repoPath: string, branch: string): Promise<GitStatus> {
    const resolved = path.resolve(repoPath);
    if (!branch || branch.startsWith('-')) throw AppError.validation('Invalid branch name.');
    const result = await runGit(resolved, ['checkout', branch]);
    if (!result.ok) throw gitError(result, 'checkout');
    return this.status(resolved);
  }

  async commit(repoPath: string, input: { message: string; files?: string[] }): Promise<{ status: GitStatus; commit: GitCommit | null }> {
    const resolved = path.resolve(repoPath);
    if (input.files && input.files.length > 0) {
      for (const file of input.files) {
        if (!isSafeRelativePath(file)) throw AppError.validation(`Invalid file path '${file}'.`);
      }
      const add = await runGit(resolved, ['add', '--', ...input.files]);
      if (!add.ok) throw gitError(add, 'add');
    } else {
      const add = await runGit(resolved, ['add', '-A']);
      if (!add.ok) throw gitError(add, 'add');
    }
    const staged = await runGit(resolved, ['diff', '--cached', '--quiet']);
    if (staged.ok) throw new AppError('Nothing to commit: no staged changes were found.', { code: ErrorCodes.VALIDATION_FAILED, status: 400 });
    if (staged.exitCode !== 1) throw gitError(staged, 'commit check');
    const commit = await runGit(resolved, ['commit', '-m', input.message]);
    if (!commit.ok) throw gitError(commit, 'commit');
    const status = await this.status(resolved);
    let latest: GitCommit | null = null;
    if (status.headSha) {
      const list = await this.commits(resolved, 1);
      latest = list[0] ?? null;
    }
    return { status, commit: latest };
  }

  /** Build the persisted LocalMapping snapshot from a fresh GitStatus. */
  toLocalMapping(repoPath: string, status: GitStatus, previous?: Partial<LocalMapping>): LocalMapping {
    return {
      path: path.resolve(repoPath),
      deviceId: previous?.deviceId ?? null,
      remoteUrl: previous?.remoteUrl ?? null,
      branch: status.branch,
      headSha: status.headSha,
      upstream: status.upstream,
      ahead: status.ahead,
      behind: status.behind,
      dirty: status.dirty,
      staged: status.staged.length,
      modified: status.modified.length,
      untracked: status.untracked.length,
      conflicted: status.conflicted.length,
      lastScannedAt: new Date().toISOString(),
      lastSyncAt: previous?.lastSyncAt ?? null,
      lastCommit: status.lastCommit,
    };
  }
}

export { errorMessage };
