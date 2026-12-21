import { Injectable } from '@nestjs/common';
import { existsSync } from 'node:fs';
import {
  PullAllInputSchema,
  SyncExecuteInputSchema,
  type LocalCommit,
  type GitStatus,
  type PullAllInput,
  type PullAllItemResult,
  type PullAllResult,
  type RemoteCompare,
  type Repository,
  type SyncAction,
  type SyncAssessment,
  type SyncExecuteInput,
  type SyncPlan,
  type SyncRecord,
  type SyncResult,
} from '@osmium/types';
import { AppError, ErrorCodes, errorMessage, nowIso } from '@osmium/shared';
import { DatabaseService } from '../database/database.module';
import { ActivityService, NotificationsService } from '../activity/activity.module';
import { GitService, parseLocalCommit, runGit } from '../git/git.service';
import { GithubService } from '../github/github.service';
import { RepositoriesService } from './repositories.service';
import { parseOrThrow } from '../common/zod';
import { byNewest } from '../common/helpers';

const FETCH_FRESHNESS_MS = 5 * 60 * 1000;
const NETWORK_TIMEOUT_MS = 180_000;

function blockedPlan(action: SyncAction, code: string, reason: string, extra: Partial<SyncPlan> = {}): SyncPlan {
  return {
    action,
    allowed: false,
    requiresConfirmation: false,
    riskLevel: 'blocked',
    reasons: [reason],
    affectedFiles: [],
    conflicts: [],
    summary: reason,
    steps: [],
    blockedReasonCode: code,
    ...extra,
  };
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

@Injectable()
export class SyncService {
  constructor(
    private readonly database: DatabaseService,
    private readonly repos: RepositoriesService,
    private readonly git: GitService,
    private readonly github: GithubService,
    private readonly activity: ActivityService,
    private readonly notifications: NotificationsService,
  ) {}

  private async logRange(repoPath: string, range: string, limit = 30): Promise<LocalCommit[]> {
    const result = await runGit(repoPath, ['log', `-n`, String(limit), '--format=%H%x1f%s%x1f%an%x1f%aI', range]);
    if (!result.ok) return [];
    const commits: LocalCommit[] = [];
    for (const line of result.stdout.split(/\r?\n/)) {
      const parsed = parseLocalCommit(line);
      if (parsed) commits.push(parsed);
    }
    return commits;
  }

  private async changedFiles(repoPath: string, range: string): Promise<string[]> {
    const result = await runGit(repoPath, ['diff', '--name-only', range]);
    if (!result.ok) return [];
    return uniqueStrings(
      result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    ).slice(0, 500);
  }

  private async lastFetchAt(repositoryId: string): Promise<string | null> {
    const records = await this.database.collection<SyncRecord>('sync-history').list();
    const latest = records
      .filter((record) => record.repositoryId === repositoryId && (record.action === 'fetch' || record.action === 'pull' || record.action === 'sync') && record.status === 'success')
      .sort(byNewest((record) => record.finishedAt))[0];
    return latest?.finishedAt ?? null;
  }

  private buildFetchPlan(): SyncPlan {
    return {
      action: 'fetch',
      allowed: true,
      requiresConfirmation: false,
      riskLevel: 'none',
      reasons: ['Fetch only downloads remote refs; it never modifies your working tree or local branches.'],
      affectedFiles: [],
      conflicts: [],
      summary: 'Fetch the latest remote refs (read-only for your working tree).',
      steps: ['git fetch --prune'],
      blockedReasonCode: null,
    };
  }

  private buildPullPlan(status: GitStatus, remote: RemoteCompare | null, affectedFiles: string[], conflicts: string[]): SyncPlan {
    const action: SyncAction = 'pull';
    if (status.operationInProgress) {
      return blockedPlan(action, 'GIT_OPERATION_IN_PROGRESS', `A git ${status.operationInProgress} is in progress. Finish or abort it manually before pulling.`);
    }
    if (status.detached || !status.branch) {
      return blockedPlan(action, 'DETACHED_HEAD', 'HEAD is detached. Check out a branch before pulling.');
    }
    if (!status.upstream) {
      return blockedPlan(action, 'NO_UPSTREAM', `Branch '${status.branch}' has no upstream tracking branch. Set one manually (git branch --set-upstream-to) before pulling.`);
    }
    if (status.conflicted.length > 0) {
      return blockedPlan(action, 'CONFLICTS_PRESENT', `${status.conflicted.length} file(s) have unresolved conflicts. Resolve them manually before pulling.`, { conflicts: status.conflicted });
    }
    if (status.dirty) {
      return blockedPlan(
        action,
        'DIRTY_WORKING_TREE',
        'You have uncommitted changes. Commit them (or stash manually) first — OSMIUM never discards uncommitted work.',
      );
    }
    if (status.ahead > 0 && status.behind > 0) {
      return blockedPlan(
        action,
        'DIVERGED',
        `Local '${status.branch}' and '${status.upstream}' have diverged (ahead ${status.ahead}, behind ${status.behind}). Resolve manually with a rebase or merge to avoid unintended history changes.`,
      );
    }
    if (status.behind === 0) {
      return {
        action,
        allowed: true,
        requiresConfirmation: false,
        riskLevel: 'none',
        reasons: ['The local branch already contains every commit from its upstream.'],
        affectedFiles: [],
        conflicts: [],
        summary: `Already up to date with ${status.upstream}.`,
        steps: [],
        blockedReasonCode: null,
      };
    }
    return {
      action,
      allowed: true,
      requiresConfirmation: true,
      riskLevel: 'confirmation',
      reasons: [
        `Fast-forward pull brings ${status.behind} commit(s) from ${status.upstream} into '${status.branch}'.`,
        'Only a fast-forward is attempted (git pull --ff-only); local commits are never rewritten or lost.',
      ],
      affectedFiles,
      conflicts,
      summary: `Pull ${status.behind} commit(s) from ${status.upstream} (fast-forward only).`,
      steps: ['git pull --ff-only'],
      blockedReasonCode: null,
    };
  }

  private buildPushPlan(status: GitStatus, remoteName: string, hasRemote: boolean): SyncPlan {
    const action: SyncAction = 'push';
    if (status.operationInProgress) {
      return blockedPlan(action, 'GIT_OPERATION_IN_PROGRESS', `A git ${status.operationInProgress} is in progress. Finish or abort it manually before pushing.`);
    }
    if (status.detached || !status.branch) {
      return blockedPlan(action, 'DETACHED_HEAD', 'HEAD is detached. Check out a branch before pushing.');
    }
    if (!hasRemote) {
      return blockedPlan(action, 'NO_REMOTE', 'No git remote is configured for this repository. Add a remote manually (git remote add origin <url>) first.');
    }
    if (status.conflicted.length > 0) {
      return blockedPlan(action, 'CONFLICTS_PRESENT', `${status.conflicted.length} file(s) have unresolved conflicts. Resolve them before pushing.`, { conflicts: status.conflicted });
    }
    if (status.behind > 0) {
      return blockedPlan(
        action,
        'BEHIND_REMOTE',
        `The branch is behind its upstream by ${status.behind} commit(s). Pull (fast-forward) first — OSMIUM never force-pushes.`,
      );
    }
    if (status.ahead === 0) {
      return {
        action,
        allowed: true,
        requiresConfirmation: false,
        riskLevel: 'none',
        reasons: ['There are no local commits waiting to be pushed.'],
        affectedFiles: [],
        conflicts: [],
        summary: 'Everything is up to date — nothing to push.',
        steps: [],
        blockedReasonCode: null,
      };
    }
    const steps = status.upstream ? ['git push'] : [`git push -u ${remoteName} ${status.branch}`];
    return {
      action,
      allowed: true,
      requiresConfirmation: true,
      riskLevel: 'confirmation',
      reasons: [
        status.upstream
          ? `Push ${status.ahead} commit(s) from '${status.branch}' to ${status.upstream}.`
          : `Publish '${status.branch}' by pushing ${status.ahead} commit(s) to ${remoteName} and setting the upstream.`,
        'Only a regular fast-forward push is used; force-push is never attempted.',
      ],
      affectedFiles: [],
      conflicts: [],
      summary: status.upstream ? `Push ${status.ahead} commit(s) to ${status.upstream}.` : `Publish '${status.branch}' to ${remoteName}.`,
      steps,
      blockedReasonCode: null,
    };
  }

  private buildSyncPlan(status: GitStatus, remote: RemoteCompare | null, pull: SyncPlan, push: SyncPlan, remoteName: string, hasRemote: boolean, affectedFiles: string[]): SyncPlan {
    const action: SyncAction = 'sync';
    if (status.operationInProgress) {
      return blockedPlan(action, 'GIT_OPERATION_IN_PROGRESS', `A git ${status.operationInProgress} is in progress. Finish or abort it manually before syncing.`);
    }
    if (status.detached || !status.branch) {
      return blockedPlan(action, 'DETACHED_HEAD', 'HEAD is detached. Check out a branch before syncing.');
    }
    if (!status.upstream) {
      if (!hasRemote) return blockedPlan(action, 'NO_REMOTE', 'No git remote is configured for this repository.');
      if (!status.dirty && status.conflicted.length === 0 && status.ahead > 0) {
        return {
          action,
          allowed: true,
          requiresConfirmation: true,
          riskLevel: 'confirmation',
          reasons: [`Publish '${status.branch}' to ${remoteName} and set its upstream.`],
          affectedFiles: [],
          conflicts: [],
          summary: `Publish '${status.branch}' to ${remoteName} (${status.ahead} commit(s)).`,
          steps: [`git push -u ${remoteName} ${status.branch}`],
          blockedReasonCode: null,
        };
      }
      return blockedPlan(action, 'NO_UPSTREAM', `Branch '${status.branch}' has no upstream tracking branch. Push once to publish it and set the upstream.`);
    }
    if (status.conflicted.length > 0) {
      return blockedPlan(action, 'CONFLICTS_PRESENT', `${status.conflicted.length} file(s) have unresolved conflicts. Resolve them manually before syncing.`, { conflicts: status.conflicted });
    }
    if (status.dirty) {
      return blockedPlan(action, 'DIRTY_WORKING_TREE', 'You have uncommitted changes. Commit them first — OSMIUM never discards uncommitted work.');
    }
    if (status.ahead > 0 && status.behind > 0) {
      return blockedPlan(
        action,
        'DIVERGED',
        `Local '${status.branch}' and '${status.upstream}' have diverged (ahead ${status.ahead}, behind ${status.behind}). Resolve manually with a rebase or merge.`,
      );
    }
    if (status.behind === 0 && status.ahead === 0) {
      return {
        action,
        allowed: true,
        requiresConfirmation: false,
        riskLevel: 'none',
        reasons: ['The local branch is already in sync with its upstream.'],
        affectedFiles: [],
        conflicts: [],
        summary: `'${status.branch}' is already in sync with ${status.upstream}.`,
        steps: [],
        blockedReasonCode: null,
      };
    }
    const steps: string[] = [];
    const reasons: string[] = [];
    if (status.behind > 0) {
      steps.push('git pull --ff-only');
      reasons.push(`Pull ${status.behind} commit(s) from ${status.upstream} using fast-forward only.`);
    }
    if (status.ahead > 0) {
      steps.push('git push');
      reasons.push(`Push ${status.ahead} local commit(s) to ${status.upstream}.`);
    }
    const parts: string[] = [];
    if (status.behind > 0) parts.push(`pull ${status.behind}`);
    if (status.ahead > 0) parts.push(`push ${status.ahead}`);
    return {
      action,
      allowed: true,
      requiresConfirmation: true,
      riskLevel: 'confirmation',
      reasons,
      affectedFiles: status.behind > 0 ? affectedFiles : [],
      conflicts: [],
      summary: `Sync '${status.branch}' with ${status.upstream}: ${parts.join(', then ')} commit(s).`,
      steps,
      blockedReasonCode: null,
    };
  }

  /** Read-only assessment of the repository state and safe fetch/pull/push/sync plans. */
  async assess(id: string): Promise<SyncAssessment> {
    const { repository, local } = await this.repos.requireMapped(id);
    const status = await this.git.status(local.path);
    const remotes = await this.git.remotes(local.path);
    const upstream = status.upstream;
    let remote: RemoteCompare | null = null;
    let affectedFiles: string[] = [];
    const conflicts = status.conflicted.slice();

    if (upstream) {
      const remoteRef = upstream;
      const remoteShaResult = await runGit(local.path, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remoteRef}`]);
      const remoteSha = remoteShaResult.ok ? remoteShaResult.stdout.trim() || null : null;
      const incomingCommits = remoteSha ? await this.logRange(local.path, `HEAD..${remoteRef}`) : [];
      const outgoingCommits = remoteSha ? await this.logRange(local.path, `${remoteRef}..HEAD`) : [];
      const lastFetch = await this.lastFetchAt(id);
      const fetchRecommended = !remoteSha || !lastFetch || Date.now() - Date.parse(lastFetch) > FETCH_FRESHNESS_MS;
      if (status.behind > 0 && remoteSha) {
        affectedFiles = await this.changedFiles(local.path, `HEAD...${remoteRef}`);
      }
      remote = {
        remoteRef,
        remoteSha,
        ahead: status.ahead,
        behind: status.behind,
        fetchRecommended,
        incomingCommits,
        outgoingCommits,
      };
    }

    const remoteName = upstream ? upstream.split('/')[0] ?? 'origin' : remotes.some((item) => item.name === 'origin') ? 'origin' : remotes[0]?.name ?? 'origin';
    const hasRemote = upstream ? remotes.some((item) => item.name === remoteName) : remotes.length > 0;
    const fetchPlan = this.buildFetchPlan();
    const pullPlan = this.buildPullPlan(status, remote, affectedFiles, conflicts);
    const pushPlan = this.buildPushPlan(status, remoteName, hasRemote);
    const syncPlan = this.buildSyncPlan(status, remote, pullPlan, pushPlan, remoteName, hasRemote, affectedFiles);

    let assessment: string;
    if (status.conflicted.length > 0) assessment = 'Resolve the merge conflicts manually before syncing.';
    else if (status.operationInProgress) assessment = `A git ${status.operationInProgress} is in progress and needs manual attention.`;
    else if (!upstream) assessment = status.ahead > 0 ? 'The branch is not published yet. Push will publish it and set the upstream.' : 'The branch has no upstream yet.';
    else if (status.ahead > 0 && status.behind > 0) assessment = 'The branch has diverged from its upstream. Resolve manually.';
    else if (status.dirty) assessment = 'The working tree has uncommitted changes. Commit them before pulling or syncing.';
    else if (status.behind > 0) assessment = `${status.behind} remote commit(s) can be pulled with a fast-forward.`;
    else if (status.ahead > 0) assessment = `${status.ahead} local commit(s) can be pushed.`;
    else assessment = 'The local branch is in sync with its upstream.';

    return {
      repositoryId: repository.id,
      repositoryName: repository.name,
      localPath: local.path,
      branch: status.branch,
      upstream: upstream ?? null,
      status,
      remote,
      plans: { fetch: fetchPlan, pull: pullPlan, push: pushPlan, sync: syncPlan },
      mapped: true,
      remoteUrl: local.remoteUrl,
      assessment,
      generatedAt: nowIso(),
    };
  }

  private commandsFor(action: SyncAction, status: GitStatus, remoteName: string): string[][] {
    if (action === 'fetch') return [['fetch', '--prune']];
    if (action === 'pull') return [['pull', '--ff-only']];
    if (action === 'push') {
      if (status.upstream) return [['push']];
      return [['push', '-u', remoteName, status.branch as string]];
    }
    const commands: string[][] = [];
    if (status.behind > 0 && status.upstream) commands.push(['pull', '--ff-only']);
    if (status.ahead > 0) {
      if (status.upstream) commands.push(['push']);
      else if (commands.length === 0) commands.push(['push', '-u', remoteName, status.branch as string]);
    }
    return commands;
  }

  /** Execute a fetch/pull/push/sync action according to its safety plan. */
  async execute(id: string, action: SyncAction, input: SyncExecuteInput = {}): Promise<SyncResult> {
    const parsed = parseOrThrow(SyncExecuteInputSchema, input ?? {}, 'Invalid sync request');
    const startedAt = nowIso();
    const assessment = await this.assess(id);
    const { repository, local } = await this.repos.requireMapped(id);
    const plan = assessment.plans[action];

    const base = { action, repositoryId: id };
    if (!plan.allowed) {
      const summary = `Blocked: ${plan.summary}`;
      const record = await this.repos.recordSync({
        repositoryId: id,
        repositoryName: repository.name,
        action,
        status: 'blocked',
        summary,
        detail: plan.reasons.join(' '),
        startedAt,
      });
      return {
        ...base,
        ok: false,
        status: 'blocked',
        summary,
        detail: plan.reasons.join(' '),
        output: '',
        plan,
        statusAfter: assessment.status,
        recordId: record.id,
        syncedAt: nowIso(),
      };
    }

    if (plan.requiresConfirmation) {
      if (parsed.confirm !== true) {
        return {
          ...base,
          ok: false,
          status: 'confirmation_required',
          summary: `Confirmation required: ${plan.summary}`,
          detail: plan.reasons.join(' '),
          output: '',
          plan,
          statusAfter: assessment.status,
          recordId: null,
          syncedAt: nowIso(),
        };
      }
      if (parsed.acknowledgedFiles !== undefined) {
        const acknowledged = new Set(parsed.acknowledgedFiles);
        const expected = new Set(plan.affectedFiles);
        const matches = acknowledged.size === expected.size && [...expected].every((file) => acknowledged.has(file));
        if (!matches) {
          throw new AppError('The acknowledged file list does not match the current sync plan. Review the updated plan and confirm again.', {
            code: ErrorCodes.CONFIRMATION_REQUIRED,
            status: 409,
            details: { affectedFiles: plan.affectedFiles },
          });
        }
      }
    }

    if (plan.steps.length === 0) {
      return {
        ...base,
        ok: true,
        status: 'success',
        summary: plan.summary,
        detail: 'Nothing to do — no commands were executed.',
        output: '',
        plan,
        statusAfter: assessment.status,
        recordId: null,
        syncedAt: nowIso(),
      };
    }

    const remoteName = assessment.upstream ? assessment.upstream.split('/')[0] ?? 'origin' : 'origin';
    const commands = this.commandsFor(action, assessment.status, remoteName);
    const outputs: string[] = [];
    let failed: { args: string[]; stderr: string; stdout: string; exitCode: number | null; timedOut: boolean } | null = null;
    let lastStatus: GitStatus = assessment.status;

    for (const args of commands) {
      const result = await runGit(local.path, args, { timeoutMs: NETWORK_TIMEOUT_MS });
      const label = `$ git ${args.join(' ')}`;
      const combined = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
      outputs.push(`${label}\n${combined || '(no output)'}`);
      if (result.ok) {
        lastStatus = await this.git.status(local.path).catch(() => lastStatus);
        continue;
      }
      failed = { args, stderr: result.stderr, stdout: result.stdout, exitCode: result.exitCode, timedOut: result.timedOut };
      break;
    }

    const output = outputs.join('\n\n').slice(0, 8000);
    const finishedAt = nowIso();
    if (failed) {
      const firstError = failed.stderr.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? failed.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? 'git command failed';
      const detail = failed.timedOut
        ? `git ${failed.args.join(' ')} timed out after ${Math.round(NETWORK_TIMEOUT_MS / 1000)} seconds.`
        : `${firstError}${failed.exitCode !== null ? ` (exit code ${failed.exitCode})` : ''}`;
      const summary = `Sync ${action} failed for '${repository.name}'.`;
      const record = await this.repos.recordSync({
        repositoryId: id,
        repositoryName: repository.name,
        action,
        status: 'failed',
        summary,
        detail,
        files: plan.affectedFiles,
        startedAt,
      });
      // Refresh the mapping to capture whatever state the failed command left behind.
      const refreshed = await this.repos.refreshLocal(id).catch(() => null);
      await this.activity.record({
        type: 'sync.failed',
        entityType: 'repository',
        entityId: id,
        projectId: repository.projectId,
        summary: `${summary} ${detail}`,
        metadata: { action, exitCode: failed.exitCode },
      });
      await this.notifications.create({
        type: 'sync',
        severity: 'error',
        title: `Sync ${action} failed: ${repository.name}`,
        message: detail,
        link: `/repositories/detail?id=${id}`,
        metadata: { repositoryId: id, action },
      });
      return {
        ...base,
        ok: false,
        status: 'failed',
        summary,
        detail,
        output,
        plan,
        statusAfter: refreshed?.status ?? lastStatus,
        recordId: record.id,
        syncedAt: finishedAt,
      };
    }

    // Success: mark lastSyncAt on the mapping, then refresh from git.
    const current = await this.repos.requireRepository(id);
    if (current.local) {
      await this.database.collection<Repository>('repositories').update(id, {
        local: { ...current.local, lastSyncAt: finishedAt, lastScannedAt: finishedAt },
        updatedAt: finishedAt,
      });
    }
    const refreshed = await this.repos.refreshLocal(id);
    const summary = `${plan.summary.replace(/\.$/, '')} — done.`;
    const record = await this.repos.recordSync({
      repositoryId: id,
      repositoryName: repository.name,
      action,
      status: 'success',
      summary,
      detail: null,
      files: plan.affectedFiles,
      startedAt,
    });
    await this.activity.record({
      type: 'sync.completed',
      entityType: 'repository',
      entityId: id,
      projectId: repository.projectId,
      summary: `Sync ${action} completed for '${repository.name}': ${plan.summary}`,
      metadata: { action, steps: plan.steps },
    });
    return {
      ...base,
      ok: true,
      status: 'success',
      summary,
      detail: null,
      output,
      plan,
      statusAfter: refreshed.status,
      recordId: record.id,
      syncedAt: finishedAt,
    };
  }

  /**
   * 1. Check connected GitHub account for any new repositories not yet imported (best-effort).
   * 2. Check for any missing/unmapped local clones under default root (find existing or clone).
   * 3. Fetch remote refs and fast-forward pull all mapped repositories. Never discards local changes.
   */
  async pullAll(input: PullAllInput = {}): Promise<PullAllResult> {
    const parsed = parseOrThrow(PullAllInputSchema, input ?? {}, 'Invalid pull-all request');
    const confirm = parsed.confirm === true;
    const syncGithubImports = parsed.syncGithubImports !== false;
    const cloneMissing = parsed.cloneMissing !== false;
    const warnings: string[] = [];
    let importedNew = 0;
    let clonedMissing = 0;
    let mappedExisting = 0;
    const cloneFailuresById = new Map<string, string>();
    const results: PullAllItemResult[] = [];
    let mapped = 0;
    let pulled = 0;
    let upToDate = 0;
    let blocked = 0;
    let failed = 0;
    let skipped = 0;

    // Step 1: Check GitHub for newly created repositories not yet imported.
    if (syncGithubImports) {
      try {
        const status = await this.github.getStatus();
        if (status.connected) {
          const existing = await this.database.collection<Repository>('repositories').list();
          const existingFullNames = new Set(
            existing.map((r) => r.github?.fullName?.toLowerCase()).filter((name): name is string => Boolean(name)),
          );
          const remoteRepos = await this.github.listRepositories({ refresh: true });
          for (const item of remoteRepos) {
            if (item.importedRepositoryId || existingFullNames.has(item.fullName.toLowerCase())) continue;
            try {
              await this.repos.create({
                name: item.name,
                description: item.description ?? undefined,
                githubFullName: item.fullName,
              });
              existingFullNames.add(item.fullName.toLowerCase());
              importedNew += 1;
            } catch (err) {
              warnings.push(`Could not import ${item.fullName}: ${errorMessage(err)}`);
            }
          }
        }
      } catch (err) {
        warnings.push(`Could not check GitHub for new repositories: ${errorMessage(err)}`);
      }
    }

    // Step 2: Detect missing local folders on disk & find/clone missing GitHub repositories.
    if (cloneMissing) {
      const currentRepos = await this.database.collection<Repository>('repositories').list();
      for (const repo of currentRepos) {
        if (repo.local && !existsSync(repo.local.path) && repo.github) {
          // Stale mapping whose folder was moved or deleted: clear so cloneAll re-finds or re-clones it.
          await this.database.collection<Repository>('repositories').update(repo.id, {
            local: null,
            updatedAt: nowIso(),
          });
        }
      }
      const needsRecovery = (await this.database.collection<Repository>('repositories').list()).some(
        (repo) => repo.origin === 'github' && !repo.local,
      );
      if (needsRecovery) {
        try {
          const cloneResult = await this.repos.cloneAll({ reuseExisting: true });
          clonedMissing = cloneResult.cloned;
          mappedExisting = cloneResult.mappedExisting;
          for (const item of cloneResult.results) {
            if (item.status === 'failed') {
              cloneFailuresById.set(item.repositoryId, item.detail ?? item.summary);
            }
          }
        } catch (err) {
          warnings.push(`Could not clone/locate missing repositories: ${errorMessage(err)}`);
        }
      }
    }

    // Step 3: Fetch remote refs and fast-forward pull every mapped repository.
    const repositories = await this.database.collection<Repository>('repositories').list();

    for (const repo of repositories) {
      if (!repo.local) {
        const cloneError = cloneFailuresById.get(repo.id);
        if (cloneError) {
          failed += 1;
          results.push({
            repositoryId: repo.id,
            repositoryName: repo.name,
            localPath: null,
            branch: repo.github?.defaultBranch ?? null,
            status: 'failed',
            summary: `Missing local clone for '${repo.name}' could not be cloned.`,
            detail: cloneError,
            behind: 0,
          });
          continue;
        }
        skipped += 1;
        results.push({
          repositoryId: repo.id,
          repositoryName: repo.name,
          localPath: null,
          branch: repo.github?.defaultBranch ?? null,
          status: 'skipped',
          summary: 'Skipped: no local clone mapped.',
          detail: null,
          behind: 0,
        });
        continue;
      }

      if (!existsSync(repo.local.path)) {
        failed += 1;
        results.push({
          repositoryId: repo.id,
          repositoryName: repo.name,
          localPath: repo.local.path,
          branch: repo.local.branch,
          status: 'failed',
          summary: `Local folder is missing: ${repo.local.path}`,
          detail: 'The mapped folder no longer exists on disk.',
          behind: 0,
        });
        continue;
      }

      mapped += 1;
      try {
        // Fetch latest remote refs first so behind/ahead counts are up to date (read-only for working tree).
        const fetchResult = await this.execute(repo.id, 'fetch', {});
        if (!fetchResult.ok) {
          failed += 1;
          results.push({
            repositoryId: repo.id,
            repositoryName: repo.name,
            localPath: repo.local.path,
            branch: repo.local.branch,
            status: 'failed',
            summary: `Fetch failed for '${repo.name}'.`,
            detail: fetchResult.detail,
            behind: repo.local.behind,
          });
          continue;
        }

        const pullResult = await this.execute(repo.id, 'pull', { confirm });
        const behind = pullResult.statusAfter?.behind ?? (pullResult.plan?.steps.length ? repo.local.behind : 0);
        const branch = pullResult.statusAfter?.branch ?? repo.local.branch;

        if (pullResult.status === 'blocked') {
          blocked += 1;
          results.push({
            repositoryId: repo.id,
            repositoryName: repo.name,
            localPath: repo.local.path,
            branch,
            status: 'blocked',
            summary: pullResult.summary,
            detail: pullResult.detail,
            behind: pullResult.statusAfter?.behind ?? 0,
          });
          continue;
        }

        if (pullResult.status === 'confirmation_required') {
          blocked += 1;
          results.push({
            repositoryId: repo.id,
            repositoryName: repo.name,
            localPath: repo.local.path,
            branch,
            status: 'blocked',
            summary: pullResult.summary,
            detail: 'Pass confirm=true to run fast-forward pulls across repositories.',
            behind,
          });
          continue;
        }

        if (!pullResult.ok) {
          failed += 1;
          results.push({
            repositoryId: repo.id,
            repositoryName: repo.name,
            localPath: repo.local.path,
            branch,
            status: 'failed',
            summary: pullResult.summary,
            detail: pullResult.detail,
            behind: pullResult.statusAfter?.behind ?? 0,
          });
          continue;
        }

        const didPull = (pullResult.plan?.steps.length ?? 0) > 0;
        if (didPull) {
          pulled += 1;
          results.push({
            repositoryId: repo.id,
            repositoryName: repo.name,
            localPath: repo.local.path,
            branch,
            status: 'pulled',
            summary: pullResult.summary,
            detail: null,
            behind: 0,
          });
        } else {
          upToDate += 1;
          results.push({
            repositoryId: repo.id,
            repositoryName: repo.name,
            localPath: repo.local.path,
            branch,
            status: 'up_to_date',
            summary: pullResult.summary,
            detail: null,
            behind: 0,
          });
        }
      } catch (err) {
        failed += 1;
        results.push({
          repositoryId: repo.id,
          repositoryName: repo.name,
          localPath: repo.local.path,
          branch: repo.local.branch,
          status: 'failed',
          summary: `Pull failed for '${repo.name}'.`,
          detail: errorMessage(err),
          behind: repo.local.behind,
        });
      }
    }

    const finishedAt = nowIso();
    await this.activity.record({
      type: 'sync.pull_all_completed',
      entityType: 'repository',
      entityId: 'all',
      summary: `Pull all completed: ${importedNew} imported, ${clonedMissing} cloned, ${mappedExisting} mapped existing, ${pulled} pulled, ${upToDate} up to date, ${blocked} blocked, ${failed} failed, ${skipped} skipped.`,
      metadata: { total: repositories.length, mapped, importedNew, clonedMissing, mappedExisting, pulled, upToDate, blocked, failed, skipped, warnings },
    });

    return {
      total: repositories.length,
      mapped,
      importedNew,
      clonedMissing,
      mappedExisting,
      pulled,
      upToDate,
      blocked,
      failed,
      skipped,
      warnings,
      results,
      finishedAt,
    };
  }

  async history(repositoryId?: string, limit = 50): Promise<SyncRecord[]> {
    let records = await this.database.collection<SyncRecord>('sync-history').list();
    if (repositoryId) records = records.filter((record) => record.repositoryId === repositoryId);
    return records.sort(byNewest((record) => record.createdAt)).slice(0, Math.min(500, Math.max(1, limit)));
  }
}

export { errorMessage };
