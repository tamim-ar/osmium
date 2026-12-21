import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import {
  CheckoutInputSchema,
  CloneAllInputSchema,
  CloneInputSchema,
  CommitInputSchema,
  CreateBranchInputSchema,
  DiscoverInputSchema,
  LocalMapInputSchema,
  RepositoryCreateInputSchema,
  RepositoryListQuerySchema,
  RepositoryUpdateInputSchema,
  type CheckoutInput,
  type CloneAllInput,
  type CloneAllResult,
  type CloneInput,
  type CloneItemResult,
  type CommitInput,
  type CreateBranchInput,
  type DiscoverInput,
  type DiscoveredRepository,
  type GitBranch,
  type GitCommit,
  type GitDiff,
  type GitDiffQuery,
  type GitRemote,
  type GitStatus,
  type LocalMapInput,
  type LocalMapping,
  type Repository,
  type RepositoryCreateInput,
  type RepositoryListQuery,
  type RepositoryUpdateInput,
  type RepositoryWithHealth,
  type SyncRecord,
} from '@osmium/types';
import { AppError, ErrorCodes, errorMessage, newId, nowIso } from '@osmium/shared';
import { DatabaseService } from '../database/database.module';
import { ActivityService, NotificationsService } from '../activity/activity.module';
import { GithubService, GITHUB_TOKEN_SECRET } from '../github/github.service';
import { GitService, runGit } from '../git/git.service';
import { EngineClientService } from '../engine/engine.client';
import { ProjectsService } from '../projects/projects.service';
import { SettingsService } from '../settings/settings.service';
import { SecretStoreService } from '../secrets/secret-store.service';
import { parseOrThrow, requireConfirm } from '../common/zod';
import { byNewest, isSafeRelativePath } from '../common/helpers';

export const STALE_MAPPING_MS = 5 * 60 * 1000;

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'out',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  '.turbo',
  '.cache',
  'target',
  'vendor',
  '.idea',
  '.vscode',
]);

/** Extract `owner/name` from a GitHub remote URL (https or ssh). */
export function parseGithubRemote(url: string | null | undefined): string | null {
  if (!url) return null;
  const cleaned = url.trim().replace(/\.git$/i, '');
  const https = /^https?:\/\/[^/]*github\.com\/([^/]+)\/([^/]+)$/i.exec(cleaned);
  if (https) return `${https[1]}/${https[2]}`;
  const ssh = /^(?:ssh:\/\/)?git@[^:]*github\.com[:/]([^/]+)\/([^/]+)$/i.exec(cleaned);
  if (ssh) return `${ssh[1]}/${ssh[2]}`;
  return null;
}

function normalizeForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function safeRepoDirName(rawName: string): string {
  const cleaned = rawName.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '-');
  if (!cleaned || cleaned === '.' || cleaned === '..' || WINDOWS_RESERVED_NAMES.test(cleaned)) {
    throw AppError.validation(`Repository name '${rawName}' cannot be used as a folder name.`);
  }
  return cleaned;
}

function assertInsideRoot(root: string, target: string): void {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw AppError.validation('Clone destination must stay inside the configured repositories root.');
  }
}

function resolveVsCodeExecutable(): string | null {
  if (process.platform === 'win32') {
    const candidates = [
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe') : null,
      process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Microsoft VS Code', 'Code.exe') : null,
      process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'Microsoft VS Code', 'Code.exe') : null,
    ].filter((item): item is string => Boolean(item));
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    for (const entry of pathEntries) {
      const siblingExe = path.resolve(entry, '..', 'Code.exe');
      if (existsSync(siblingExe)) return siblingExe;
    }
    return null;
  }
  if (process.platform === 'darwin') {
    const macApp = '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code';
    if (existsSync(macApp)) return macApp;
    return 'code';
  }
  return 'code';
}

export function computeRepositoryHealth(repository: Repository, now = Date.now()): RepositoryWithHealth['health'] {
  const local = repository.local;
  if (!local) {
    return {
      status: 'unmapped',
      labels: ['Unmapped'],
      localStatus: 'Not mapped',
      remoteStatus: '—',
      stale: false,
      reasons: ['No local clone is mapped to this repository yet.'],
    };
  }
  const reasons: string[] = [];
  const labels: string[] = [];
  const scannedAt = local.lastScannedAt ? Date.parse(local.lastScannedAt) : 0;
  const stale = !scannedAt || now - scannedAt > STALE_MAPPING_MS;
  const localStatus = local.branch ? local.branch : local.headSha ? 'Detached HEAD' : 'No commits';
  const remoteStatus = local.upstream ? `↑${local.ahead} ↓${local.behind}` : local.remoteUrl ? 'No upstream' : 'No remote';
  if (stale) {
    labels.push('Stale');
    reasons.push('The local Git status was scanned more than 5 minutes ago; refresh to update.');
  }
  if (local.conflicted > 0) {
    labels.push(`${local.conflicted} conflict(s)`);
    reasons.push(`${local.conflicted} file(s) have merge conflicts that need manual resolution.`);
  }
  if (local.dirty) {
    labels.push('Uncommitted changes');
    reasons.push(`${local.staged + local.modified + local.untracked} uncommitted change(s) in the working tree.`);
  }
  if (local.ahead > 0) labels.push(`Ahead ${local.ahead}`);
  if (local.behind > 0) labels.push(`Behind ${local.behind}`);
  if (local.ahead > 0 && local.behind > 0) reasons.push('Local and remote branches have diverged.');
  else if (local.behind > 0) reasons.push(`${local.behind} remote commit(s) are not pulled yet.`);
  if (!local.upstream && local.branch) reasons.push('The current branch has no upstream tracking branch.');
  if (local.conflicted > 0 || local.ahead > 0 && local.behind > 0) {
    return { status: 'diverged', labels, localStatus, remoteStatus, stale, reasons };
  }
  if (local.conflicted > 0 || local.behind > 0) {
    return { status: 'attention', labels, localStatus, remoteStatus, stale, reasons };
  }
  if (local.dirty) return { status: 'dirty', labels, localStatus, remoteStatus, stale, reasons };
  if (reasons.length > 0) return { status: 'attention', labels, localStatus, remoteStatus, stale, reasons };
  return { status: 'healthy', labels: labels.length > 0 ? labels : ['Clean'], localStatus, remoteStatus, stale, reasons };
}

@Injectable()
export class RepositoriesService {
  private readonly logger = new Logger('Repositories');

  constructor(
    private readonly database: DatabaseService,
    private readonly activity: ActivityService,
    private readonly notifications: NotificationsService,
    private readonly projects: ProjectsService,
    private readonly github: GithubService,
    private readonly git: GitService,
    private readonly engine: EngineClientService,
    private readonly settings: SettingsService,
    private readonly secrets: SecretStoreService,
  ) {}

  /* ---------------------------------- reads --------------------------------- */

  private withHealth(repository: Repository): RepositoryWithHealth {
    return { ...repository, health: computeRepositoryHealth(repository) };
  }

  async list(query: RepositoryListQuery = {}): Promise<RepositoryWithHealth[]> {
    const parsed = parseOrThrow(RepositoryListQuerySchema, query, 'Invalid repository filters');
    let items = await this.database.collection<Repository>('repositories').list();
    if (parsed.projectId) items = items.filter((repo) => repo.projectId === parsed.projectId);
    if (parsed.unassigned === 'true') items = items.filter((repo) => repo.projectId === null);
    if (parsed.origin) items = items.filter((repo) => repo.origin === parsed.origin);
    if (parsed.mapped === 'true') items = items.filter((repo) => repo.local !== null);
    if (parsed.mapped === 'false') items = items.filter((repo) => repo.local === null);
    const needle = parsed.search?.trim().toLowerCase();
    if (needle) {
      items = items.filter((repo) =>
        `${repo.name} ${repo.description} ${repo.github?.fullName ?? ''} ${repo.local?.path ?? ''} ${repo.tags.join(' ')}`.toLowerCase().includes(needle),
      );
    }
    return items.sort(byNewest((repo) => repo.updatedAt)).map((repo) => this.withHealth(repo));
  }

  async requireRepository(id: string): Promise<Repository> {
    const repo = await this.database.collection<Repository>('repositories').get(id);
    if (!repo) throw AppError.notFound('Repository', id);
    return repo;
  }

  async get(id: string): Promise<RepositoryWithHealth> {
    return this.withHealth(await this.requireRepository(id));
  }

  async requireMapped(id: string): Promise<{ repository: Repository; local: LocalMapping }> {
    const repository = await this.requireRepository(id);
    if (!repository.local) {
      throw new AppError('This repository has no local clone mapped. Map a local folder first.', {
        code: ErrorCodes.REPOSITORY_NOT_MAPPED,
        status: 409,
      });
    }
    return { repository, local: repository.local };
  }

  /* ---------------------------------- writes -------------------------------- */

  async create(input: RepositoryCreateInput): Promise<RepositoryWithHealth> {
    const parsed = parseOrThrow(RepositoryCreateInputSchema, input, 'Invalid repository');
    if (parsed.projectId) await this.projects.requireProject(parsed.projectId);
    const now = nowIso();
    let github = null;
    if (parsed.githubFullName) {
      const existing = await this.database.collection<Repository>('repositories').list();
      const duplicate = existing.find((repo) => repo.github?.fullName.toLowerCase() === parsed.githubFullName?.toLowerCase());
      if (duplicate) {
        throw AppError.conflict(`GitHub repository '${parsed.githubFullName}' has already been imported as '${duplicate.name}'.`);
      }
      const [owner, name] = parsed.githubFullName.split('/') as [string, string];
      github = await this.github.fetchRepository(owner, name);
    }
    const record: Repository = {
      id: newId('repo'),
      projectId: parsed.projectId ?? null,
      name: parsed.name,
      description: parsed.description ?? github?.description ?? '',
      origin: github ? 'github' : 'local',
      github,
      local: null,
      tags: parsed.tags ?? [],
      createdAt: now,
      updatedAt: now,
    };
    await this.database.collection<Repository>('repositories').insert(record);
    await this.activity.record({
      type: 'repository.created',
      entityType: 'repository',
      entityId: record.id,
      projectId: record.projectId,
      summary: github ? `Imported GitHub repository ${github.fullName}` : `Created repository '${record.name}'`,
    });
    return this.withHealth(record);
  }

  async update(id: string, input: RepositoryUpdateInput): Promise<RepositoryWithHealth> {
    const patch = parseOrThrow(RepositoryUpdateInputSchema, input, 'Invalid repository update');
    const existing = await this.requireRepository(id);
    if (patch.projectId !== undefined && patch.projectId !== null) {
      if (patch.projectId !== existing.projectId) await this.projects.requireProject(patch.projectId);
    }
    const updated: Repository = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.projectId !== undefined ? { projectId: patch.projectId } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
      updatedAt: nowIso(),
    };
    const saved = await this.database.collection<Repository>('repositories').update(id, updated);
    await this.activity.record({
      type: 'repository.updated',
      entityType: 'repository',
      entityId: id,
      projectId: saved.projectId,
      summary: `Updated repository '${saved.name}'`,
      metadata: { fields: Object.keys(patch) },
    });
    return this.withHealth(saved);
  }

  async remove(id: string, confirm: unknown): Promise<{ deleted: boolean; id: string; unmapped: boolean }> {
    const existing = await this.requireRepository(id);
    requireConfirm(
      confirm,
      `Deleting repository '${existing.name}' removes it from OSMIUM. The files on disk are never touched. Pass confirm=true to proceed.`,
    );
    await this.database.collection<Repository>('repositories').remove(id);
    await this.activity.record({
      type: 'repository.deleted',
      entityType: 'repository',
      entityId: id,
      projectId: existing.projectId,
      summary: `Deleted repository '${existing.name}' (files on disk were not modified)`,
    });
    return { deleted: true, id, unmapped: existing.local !== null };
  }

  /* --------------------------------- mapping -------------------------------- */

  private async resolveCloneRoot(override?: string): Promise<string> {
    if (override?.trim()) {
      const resolved = path.resolve(override.trim());
      await fs.mkdir(resolved, { recursive: true });
      return resolved;
    }
    const settings = await this.settings.get();
    const root = path.resolve(settings.repositories.defaultRoot);
    await fs.mkdir(root, { recursive: true });
    return root;
  }

  private async cloneOrMapOne(
    repository: Repository,
    root: string,
    reuseExisting: boolean,
    discoveredByFullName: Map<string, DiscoveredRepository>,
    authToken: string | null,
  ): Promise<CloneItemResult> {
    const fullName = repository.github?.fullName ?? null;
    if (repository.local) {
      return {
        repositoryId: repository.id,
        repositoryName: repository.name,
        githubFullName: fullName,
        localPath: repository.local.path,
        status: 'already_mapped',
        summary: `Already mapped to ${repository.local.path}`,
        detail: null,
      };
    }
    if (!repository.github || !fullName) {
      return {
        repositoryId: repository.id,
        repositoryName: repository.name,
        githubFullName: null,
        localPath: null,
        status: 'skipped',
        summary: 'Not a GitHub repository — skipped cloning.',
        detail: null,
      };
    }

    const startedAt = nowIso();
    // 1. Reuse an existing local clone matching owner/name under root
    if (reuseExisting) {
      const existing = discoveredByFullName.get(fullName.toLowerCase());
      if (existing && !existing.alreadyMappedRepositoryId) {
        await this.git.ensureSafeDirectory(existing.path);
        await this.mapLocal(repository.id, { path: existing.path });
        discoveredByFullName.delete(fullName.toLowerCase());
        return {
          repositoryId: repository.id,
          repositoryName: repository.name,
          githubFullName: fullName,
          localPath: existing.path,
          status: 'mapped_existing',
          summary: `Mapped existing local clone at ${existing.path}`,
          detail: null,
        };
      }
    }

    // 2. Otherwise clone into <root>/<repoName>
    const dirName = safeRepoDirName(repository.github.name);
    const targetDir = path.join(root, dirName);
    assertInsideRoot(root, targetDir);

    if (existsSync(targetDir)) {
      const remoteUrl = (await this.git.remoteUrl(targetDir, 'origin').catch(() => null)) ?? (await this.git.readOriginFromGitConfig(targetDir, 'origin'));
      const remoteFullName = parseGithubRemote(remoteUrl);
      if (remoteFullName && remoteFullName.toLowerCase() === fullName.toLowerCase()) {
        await this.git.ensureSafeDirectory(targetDir);
        await this.mapLocal(repository.id, { path: targetDir });
        return {
          repositoryId: repository.id,
          repositoryName: repository.name,
          githubFullName: fullName,
          localPath: targetDir,
          status: 'mapped_existing',
          summary: `Mapped existing local clone at ${targetDir}`,
          detail: null,
        };
      }
      throw AppError.conflict(`Folder '${targetDir}' already exists and is not a clone of ${fullName}.`);
    }

    const cloneUrl = `https://github.com/${fullName}.git`;
    await this.git.clone(cloneUrl, targetDir, { authToken });
    await this.mapLocal(repository.id, { path: targetDir });
    await this.recordSync({
      repositoryId: repository.id,
      repositoryName: repository.name,
      action: 'clone',
      status: 'success',
      summary: `Cloned ${fullName} to ${targetDir}`,
      startedAt,
    });
    await this.activity.record({
      type: 'repository.cloned',
      entityType: 'repository',
      entityId: repository.id,
      projectId: repository.projectId,
      summary: `Cloned '${fullName}' to ${targetDir}`,
      metadata: { path: targetDir, githubFullName: fullName },
    });
    return {
      repositoryId: repository.id,
      repositoryName: repository.name,
      githubFullName: fullName,
      localPath: targetDir,
      status: 'cloned',
      summary: `Cloned to ${targetDir}`,
      detail: null,
    };
  }

  /** Clone a single imported GitHub repository into the default repositories root (or map if already present). */
  async cloneRepository(id: string, input: CloneInput = {}): Promise<{ repository: RepositoryWithHealth; result: CloneItemResult }> {
    const parsed = parseOrThrow(CloneInputSchema, input, 'Invalid clone request');
    const repository = await this.requireRepository(id);
    const root = await this.resolveCloneRoot(parsed.targetDir);
    const reuseExisting = parsed.reuseExisting !== false;
    const discoveredByFullName = new Map<string, DiscoveredRepository>();
    if (reuseExisting && !repository.local && repository.github) {
      const found = await this.discover({ roots: [root], maxDepth: 3 });
      for (const item of found) {
        if (item.remoteFullName && !discoveredByFullName.has(item.remoteFullName.toLowerCase())) {
          discoveredByFullName.set(item.remoteFullName.toLowerCase(), item);
        }
      }
    }
    const authToken = await this.secrets.get(GITHUB_TOKEN_SECRET).catch(() => null);
    const result = await this.cloneOrMapOne(repository, root, reuseExisting, discoveredByFullName, authToken);
    return { repository: await this.get(id), result };
  }

  /** Clone all unmapped imported GitHub repositories (reusing existing clones under the default root). */
  async cloneAll(input: CloneAllInput = {}): Promise<CloneAllResult> {
    const parsed = parseOrThrow(CloneAllInputSchema, input, 'Invalid clone-all request');
    const root = await this.resolveCloneRoot(parsed.targetDir);
    const reuseExisting = parsed.reuseExisting !== false;
    const repositories = await this.database.collection<Repository>('repositories').list();
    const discoveredByFullName = new Map<string, DiscoveredRepository>();
    if (reuseExisting) {
      const found = await this.discover({ roots: [root], maxDepth: 3 });
      for (const item of found) {
        if (item.remoteFullName && !item.alreadyMappedRepositoryId && !discoveredByFullName.has(item.remoteFullName.toLowerCase())) {
          discoveredByFullName.set(item.remoteFullName.toLowerCase(), item);
        }
      }
    }
    const authToken = await this.secrets.get(GITHUB_TOKEN_SECRET).catch(() => null);

    let cloned = 0;
    let mappedExisting = 0;
    let alreadyMapped = 0;
    let failed = 0;
    let skipped = 0;
    const results: CloneItemResult[] = [];

    for (const repo of repositories) {
      try {
        const item = await this.cloneOrMapOne(repo, root, reuseExisting, discoveredByFullName, authToken);
        results.push(item);
        if (item.status === 'cloned') cloned += 1;
        else if (item.status === 'mapped_existing') mappedExisting += 1;
        else if (item.status === 'already_mapped') alreadyMapped += 1;
        else if (item.status === 'skipped') skipped += 1;
        else failed += 1;
      } catch (err) {
        failed += 1;
        results.push({
          repositoryId: repo.id,
          repositoryName: repo.name,
          githubFullName: repo.github?.fullName ?? null,
          localPath: null,
          status: 'failed',
          summary: `Failed to clone '${repo.name}'.`,
          detail: errorMessage(err),
        });
      }
    }

    const finishedAt = nowIso();
    await this.activity.record({
      type: 'repository.clone_all_completed',
      entityType: 'repository',
      entityId: 'all',
      summary: `Clone all completed: ${cloned} cloned, ${mappedExisting} mapped existing, ${alreadyMapped} already mapped, ${failed} failed, ${skipped} skipped.`,
      metadata: { root, total: repositories.length, cloned, mappedExisting, alreadyMapped, failed, skipped },
    });

    return {
      root,
      total: repositories.length,
      cloned,
      mappedExisting,
      alreadyMapped,
      failed,
      skipped,
      results,
      finishedAt,
    };
  }

  /** Open a mapped local repository folder in Visual Studio Code. */
  async openInVsCode(id: string): Promise<{ opened: true; path: string; executable: string }> {
    const { repository, local } = await this.requireMapped(id);
    const resolved = path.resolve(local.path);
    let stat;
    try {
      stat = await fs.stat(resolved);
    } catch {
      throw new AppError(`Local folder '${resolved}' does not exist or is not accessible.`, {
        code: ErrorCodes.NOT_FOUND,
        status: 404,
      });
    }
    if (!stat.isDirectory()) {
      throw AppError.validation(`Path '${resolved}' is not a directory.`);
    }
    const executable = resolveVsCodeExecutable();
    if (!executable) {
      throw new AppError('Visual Studio Code was not found on this machine. Install VS Code or add it to PATH.', {
        code: ErrorCodes.NOT_FOUND,
        status: 404,
      });
    }
    await new Promise<void>((resolve, reject) => {
      const child = spawn(executable, [resolved], {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false,
      });
      child.once('error', (err) => reject(err));
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    }).catch((err) => {
      throw new AppError(`Could not launch VS Code: ${errorMessage(err)}`, {
        code: ErrorCodes.INTERNAL_ERROR,
        status: 500,
      });
    });
    await this.activity.record({
      type: 'repository.opened_vscode',
      entityType: 'repository',
      entityId: id,
      projectId: repository.projectId,
      summary: `Opened '${repository.name}' in VS Code`,
      metadata: { path: resolved },
    });
    return { opened: true, path: resolved, executable };
  }

  private async registerWorkspaceBestEffort(repoPath: string): Promise<{ registered: boolean; warning: string | null }> {
    try {
      await this.engine.registerWorkspace(repoPath);
      return { registered: true, warning: null };
    } catch (error) {
      const warning = `The Python engine could not register this workspace yet (${errorMessage(error)}). Automation jobs will retry when they run.`;
      this.logger.warn(warning);
      return { registered: false, warning };
    }
  }

  async recordSync(input: {
    repositoryId: string;
    repositoryName: string;
    action: SyncRecord['action'];
    status: SyncRecord['status'];
    summary: string;
    detail?: string | null;
    files?: string[];
    startedAt: string;
  }): Promise<SyncRecord> {
    const finishedAt = nowIso();
    const record: SyncRecord = {
      id: newId('syn'),
      repositoryId: input.repositoryId,
      repositoryName: input.repositoryName,
      deviceId: null,
      action: input.action,
      status: input.status,
      summary: input.summary.slice(0, 500),
      detail: input.detail ? input.detail.slice(0, 4000) : null,
      files: input.files ?? [],
      startedAt: input.startedAt,
      finishedAt,
      durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(input.startedAt)) || 0,
      createdAt: finishedAt,
    };
    await this.database.collection<SyncRecord>('sync-history').insert(record);
    // Trim history to the most recent 500 records.
    const all = await this.database.collection<SyncRecord>('sync-history').list();
    if (all.length > 500) {
      const sorted = [...all].sort(byNewest((item) => item.createdAt));
      const excess = new Set(sorted.slice(500).map((item) => item.id));
      await this.database.collection<SyncRecord>('sync-history').removeWhere((item) => excess.has(item.id));
    }
    return record;
  }

  async mapLocal(id: string, input: LocalMapInput): Promise<RepositoryWithHealth> {
    const parsed = parseOrThrow(LocalMapInputSchema, input, 'Invalid local mapping');
    const repository = await this.requireRepository(id);
    const root = await this.git.resolveRepositoryRoot(parsed.path);
    const normalizedRoot = normalizeForCompare(root);
    const others = await this.database.collection<Repository>('repositories').list();
    const conflict = others.find((repo) => repo.id !== id && repo.local && normalizeForCompare(repo.local.path) === normalizedRoot);
    if (conflict) {
      throw AppError.conflict(`That folder is already mapped to repository '${conflict.name}'. Unmap it there first.`);
    }
    const status = await this.git.status(root);
    const remotes = await this.git.remotes(root);
    const remoteUrl = remotes.find((remote) => remote.name === 'origin')?.url ?? remotes[0]?.url ?? null;
    const startedAt = nowIso();
    const mapping: LocalMapping = {
      ...this.git.toLocalMapping(root, status, { deviceId: parsed.deviceId ?? null, lastSyncAt: null }),
      remoteUrl,
      lastScannedAt: nowIso(),
    };
    const saved = await this.database.collection<Repository>('repositories').update(id, { local: mapping, updatedAt: nowIso() });
    await this.recordSync({
      repositoryId: id,
      repositoryName: repository.name,
      action: 'map',
      status: 'success',
      summary: `Mapped local folder ${root} (branch ${status.branch ?? 'detached'})`,
      startedAt,
    });
    await this.activity.record({
      type: 'repository.mapped',
      entityType: 'repository',
      entityId: id,
      projectId: repository.projectId,
      summary: `Mapped local folder to repository '${repository.name}'`,
      metadata: { path: root, branch: status.branch },
    });
    const workspace = await this.registerWorkspaceBestEffort(root);
    const result = this.withHealth(saved);
    if (!workspace.registered && workspace.warning) {
      // Surface the warning in activity so the UI can explain why automation isn't ready yet.
      await this.activity.record({
        type: 'repository.engine_registration_pending',
        entityType: 'repository',
        entityId: id,
        projectId: repository.projectId,
        summary: workspace.warning,
      });
    }
    return result;
  }

  async unmapLocal(id: string, confirm: unknown): Promise<RepositoryWithHealth> {
    const repository = await this.requireRepository(id);
    requireConfirm(confirm, 'Unmapping removes the local folder association from OSMIUM. The files on disk are untouched. Pass confirm=true to proceed.');
    if (!repository.local) throw AppError.conflict('This repository is not mapped to a local folder.');
    const startedAt = nowIso();
    const saved = await this.database.collection<Repository>('repositories').update(id, { local: null, updatedAt: nowIso() });
    await this.recordSync({
      repositoryId: id,
      repositoryName: repository.name,
      action: 'unmap',
      status: 'success',
      summary: `Unmapped local folder ${repository.local.path}`,
      startedAt,
    });
    await this.activity.record({
      type: 'repository.unmapped',
      entityType: 'repository',
      entityId: id,
      projectId: repository.projectId,
      summary: `Unmapped local folder from repository '${repository.name}'`,
    });
    return this.withHealth(saved);
  }

  /** Refresh the persisted LocalMapping from a fresh `git status`. */
  async refreshLocal(id: string): Promise<{ repository: RepositoryWithHealth; status: GitStatus }> {
    const { repository, local } = await this.requireMapped(id);
    const status = await this.git.status(local.path);
    const mapping: LocalMapping = {
      ...this.git.toLocalMapping(local.path, status, { deviceId: local.deviceId, lastSyncAt: local.lastSyncAt }),
      remoteUrl: local.remoteUrl,
      lastScannedAt: nowIso(),
    };
    const saved = await this.database.collection<Repository>('repositories').update(id, { local: mapping, updatedAt: nowIso() });
    return { repository: this.withHealth(saved), status };
  }

  /* ------------------------------- git reading ------------------------------ */

  async status(id: string): Promise<GitStatus> {
    const { local } = await this.requireMapped(id);
    const status = await this.git.status(local.path);
    return status;
  }

  async branches(id: string): Promise<GitBranch[]> {
    const { local } = await this.requireMapped(id);
    return this.git.branches(local.path);
  }

  async commits(id: string, limit = 20): Promise<GitCommit[]> {
    const { local } = await this.requireMapped(id);
    return this.git.commits(local.path, limit);
  }

  async remotes(id: string): Promise<GitRemote[]> {
    const { local } = await this.requireMapped(id);
    return this.git.remotes(local.path);
  }

  async diff(id: string, query: GitDiffQuery): Promise<GitDiff> {
    const { local } = await this.requireMapped(id);
    if (query.file && !isSafeRelativePath(query.file)) throw AppError.validation('Invalid file path for diff.');
    return this.git.diff(local.path, { file: query.file, staged: query.staged === 'true' });
  }

  /* ------------------------------- git writing ------------------------------ */

  async createBranch(id: string, input: CreateBranchInput): Promise<{ repository: RepositoryWithHealth; status: GitStatus; branches: GitBranch[] }> {
    const parsed = parseOrThrow(CreateBranchInputSchema, input, 'Invalid branch');
    const { local, repository } = await this.requireMapped(id);
    const result = await this.git.createBranch(local.path, parsed);
    const refreshed = await this.refreshLocal(id);
    await this.activity.record({
      type: 'git.branch_created',
      entityType: 'repository',
      entityId: id,
      projectId: repository.projectId,
      summary: `Created branch '${parsed.name}' in '${repository.name}'${parsed.checkout ? ' and checked it out' : ''}`,
    });
    return { repository: refreshed.repository, status: result.status, branches: result.branch };
  }

  async checkout(id: string, input: CheckoutInput): Promise<{ repository: RepositoryWithHealth; status: GitStatus }> {
    const parsed = parseOrThrow(CheckoutInputSchema, input, 'Invalid checkout request');
    const { local, repository } = await this.requireMapped(id);
    const before = await this.git.status(local.path);
    if (before.operationInProgress) {
      throw AppError.conflict(`A git ${before.operationInProgress} is in progress. Finish or abort it manually before switching branches.`, ErrorCodes.GIT_CONFLICT);
    }
    if (before.dirty && parsed.confirm !== true) {
      throw new AppError(
        'Switching branches with uncommitted changes can fail or carry changes along. OSMIUM never discards uncommitted changes — review your changes and confirm (confirm=true) to continue.',
        { code: ErrorCodes.CONFIRMATION_REQUIRED, status: 409, details: { branch: parsed.branch, dirty: true } },
      );
    }
    await this.git.checkout(local.path, parsed.branch);
    const refreshed = await this.refreshLocal(id);
    await this.activity.record({
      type: 'git.checked_out',
      entityType: 'repository',
      entityId: id,
      projectId: repository.projectId,
      summary: `Checked out '${parsed.branch}' in '${repository.name}'`,
    });
    return { repository: refreshed.repository, status: refreshed.status };
  }

  async commit(id: string, input: CommitInput): Promise<{ repository: RepositoryWithHealth; status: GitStatus; commit: GitCommit | null }> {
    const parsed = parseOrThrow(CommitInputSchema, input, 'Invalid commit');
    const { local, repository } = await this.requireMapped(id);
    const before = await this.git.status(local.path);
    if (before.operationInProgress) {
      throw AppError.conflict(`A git ${before.operationInProgress} is in progress. Resolve it before committing.`, ErrorCodes.GIT_CONFLICT);
    }
    if (!before.dirty) throw AppError.validation('There are no changes to commit.');
    const result = await this.git.commit(local.path, parsed);
    const refreshed = await this.refreshLocal(id);
    await this.activity.record({
      type: 'git.committed',
      entityType: 'repository',
      entityId: id,
      projectId: repository.projectId,
      summary: `Committed ${result.commit?.shortSha ?? 'changes'} in '${repository.name}': ${parsed.message.split(/\r?\n/)[0]}`,
    });
    return { repository: refreshed.repository, status: refreshed.status, commit: result.commit };
  }

  /* -------------------------------- discovery ------------------------------- */

  private async inspectDiscoveredFolder(
    dir: string,
    mappedByPath: Map<string, string>,
    githubByFullName: Map<string, string>,
  ): Promise<DiscoveredRepository | null> {
    let root: string;
    let status: GitStatus;
    try {
      root = await this.git.resolveRepositoryRoot(dir);
      status = await this.git.status(root);
    } catch {
      const fallbackUrl = await this.git.readOriginFromGitConfig(dir, 'origin');
      const fallbackFullName = parseGithubRemote(fallbackUrl);
      if (fallbackFullName && githubByFullName.has(fallbackFullName.toLowerCase())) {
        try {
          await this.git.ensureSafeDirectory(dir);
          root = await this.git.resolveRepositoryRoot(dir);
          status = await this.git.status(root);
        } catch {
          return null;
        }
      } else {
        return null;
      }
    }
    const remoteUrl = (await this.git.remoteUrl(root, 'origin').catch(() => null)) ?? null;
    const remoteFullName = parseGithubRemote(remoteUrl);
    return {
      path: root,
      name: path.basename(root),
      remoteUrl,
      remoteFullName,
      branch: status.branch,
      dirty: status.dirty,
      headSha: status.headSha,
      lastCommit: status.lastCommit,
      alreadyMappedRepositoryId: mappedByPath.get(normalizeForCompare(root)) ?? null,
      matchedGithubRepositoryId: remoteFullName ? githubByFullName.get(remoteFullName.toLowerCase()) ?? null : null,
    };
  }

  /** Walk the given roots looking for git repositories (read-only). */
  async discover(input: DiscoverInput): Promise<DiscoveredRepository[]> {
    const parsed = parseOrThrow(DiscoverInputSchema, input, 'Invalid discovery request');
    const maxDepth = parsed.maxDepth ?? 3;
    const repositories = await this.database.collection<Repository>('repositories').list();
    const mappedByPath = new Map<string, string>();
    const githubByFullName = new Map<string, string>();
    for (const repo of repositories) {
      if (repo.local) mappedByPath.set(normalizeForCompare(repo.local.path), repo.id);
      if (repo.github) githubByFullName.set(repo.github.fullName.toLowerCase(), repo.id);
    }
    const found = new Map<string, DiscoveredRepository>();
    for (const rawRoot of parsed.roots) {
      const root = path.resolve(rawRoot);
      try {
        const stat = await fs.stat(root);
        if (!stat.isDirectory()) continue;
      } catch {
        continue;
      }
      const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
      while (queue.length > 0) {
        const { dir, depth } = queue.shift() as { dir: string; depth: number };
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        if (entries.some((entry) => entry.name === '.git')) {
          const inspected = await this.inspectDiscoveredFolder(dir, mappedByPath, githubByFullName);
          if (inspected) {
            const key = normalizeForCompare(inspected.path);
            if (!found.has(key)) found.set(key, inspected);
            continue; // do not descend into a repository
          }
        }
        if (depth >= maxDepth) continue;
        for (const entry of entries) {
          if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
          queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
        }
      }
    }
    return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Best-effort resolution of the remote URL's GitHub full name (used by discovery/UI). */
  static githubFullNameFromRemote(url: string | null | undefined): string | null {
    return parseGithubRemote(url);
  }
}

export { runGit };
