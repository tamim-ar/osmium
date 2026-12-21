import fs from 'node:fs/promises';
import path from 'node:path';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  ACTIVE_JOB_STATUSES,
  ApiCollectionJobConfigSchema,
  ApiJobConfigSchema,
  BrowserJobConfigSchema,
  CustomJobConfigSchema,
  JobCreateInputSchema,
  JobListQuerySchema,
  MobileJobConfigSchema,
  PytestJobConfigSchema,
  type ApiCollectionJobConfig,
  type ApiJobConfig,
  type AutomationJob,
  type BrowserJobConfig,
  type CustomJobConfig,
  type Environment,
  type EngineJob,
  type JobArtifact,
  type JobCreateInput,
  type JobKind,
  type JobListQuery,
  type JobStatus,
  type MobileJobConfig,
  type PytestJobConfig,
  type Repository,
  type Settings,
} from '@nexora/types';
import { AppError, ErrorCodes, errorMessage, isSensitiveKey, newId, nowIso, redactSecrets, truncate } from '@nexora/shared';
import { z } from 'zod';
import { DatabaseService } from '../database/database.module';
import { ActivityService, NotificationsService } from '../activity/activity.module';
import { EngineClientService } from '../engine/engine.client';
import { ApiTestingService, interpolateVariables, type EngineRequestSpec } from '../api-testing/api-testing.service';
import { RUNTIME_CONFIG, type RuntimeConfig } from '../runtime/runtime.config';
import { parseOrThrow, requireConfirm } from '../common/zod';
import { byNewest, sanitizeFilename } from '../common/helpers';

const MAX_LOG_TAIL_CHARS = 24_000;
const TAIL_FETCH_BYTES = 32_768;
const MAX_LOCAL_ARTIFACTS = 24;
const MAX_LOCAL_ARTIFACT_BYTES = 40 * 1024 * 1024;

export const TERMINAL_JOB_STATUSES: JobStatus[] = ['succeeded', 'failed', 'cancelled', 'timed_out', 'error'];

const JobRetryInputSchema = z
  .object({
    name: z.string().trim().min(1).max(160).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .optional();

export interface JobLogsView {
  jobId: string;
  offset: number;
  totalBytes: number;
  content: string;
  truncated: boolean;
  source: 'engine' | 'persisted';
}

export type JobRetryInput = z.infer<typeof JobRetryInputSchema>;

interface CompiledJob {
  engineConfig: Record<string, unknown>;
  storedConfig: Record<string, unknown>;
  repositoryPath: string | null;
  repositoryId: string | null;
}

function isTerminal(status: JobStatus): boolean {
  return TERMINAL_JOB_STATUSES.includes(status);
}

function stripInternalKeys(config: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (key.startsWith('_')) continue;
    output[key] = value;
  }
  return output;
}

/** Redact sensitive env/header/capability values before persisting a job config in the JSON database. */
export function sanitizeConfigForStorage(kind: JobKind, config: Record<string, unknown>): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(config ?? {})) as Record<string, unknown>;
  const redacted: string[] = [];
  const redactMap = (value: unknown, prefix: string): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (isSensitiveKey(key) && typeof record[key] === 'string') {
        record[key] = '[REDACTED]';
        redacted.push(`${prefix}.${key}`);
      }
    }
  };
  const redactKeyValueList = (value: unknown, prefix: string): void => {
    if (!Array.isArray(value)) return;
    for (const item of value) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as { key?: unknown; value?: unknown };
      if (typeof entry.key === 'string' && isSensitiveKey(entry.key) && typeof entry.value === 'string') {
        entry.value = '[REDACTED]';
        redacted.push(`${prefix}.${entry.key}`);
      }
    }
  };
  if (clone.env) redactMap(clone.env, 'env');
  if (clone.headers) {
    if (Array.isArray(clone.headers)) redactKeyValueList(clone.headers, 'headers');
    else redactMap(clone.headers, 'headers');
  }
  if (clone.capabilities) redactMap(clone.capabilities, 'capabilities');
  if (clone.request && typeof clone.request === 'object' && !Array.isArray(clone.request)) {
    const request = clone.request as Record<string, unknown>;
    redactKeyValueList(request.headers, 'request.headers');
  }
  if (redacted.length > 0) clone._redactedKeys = redacted;
  return clone;
}

@Injectable()
export class JobsService {
  private readonly logger = new Logger('Jobs');
  private readonly syncing = new Set<string>();

  constructor(
    private readonly database: DatabaseService,
    private readonly activity: ActivityService,
    private readonly notifications: NotificationsService,
    private readonly engine: EngineClientService,
    private readonly apiTesting: ApiTestingService,
    @Inject(RUNTIME_CONFIG) private readonly runtime: RuntimeConfig,
  ) {}

  /* ---------------------------------- reads --------------------------------- */

  async list(query: JobListQuery = {}): Promise<AutomationJob[]> {
    const parsed = parseOrThrow(JobListQuerySchema, query, 'Invalid job filters');
    let items = await this.database.collection<AutomationJob>('jobs').list();
    if (parsed.kind) items = items.filter((job) => job.kind === parsed.kind);
    if (parsed.status) items = items.filter((job) => job.status === parsed.status);
    if (parsed.projectId) items = items.filter((job) => job.projectId === parsed.projectId);
    if (parsed.repositoryId) items = items.filter((job) => job.repositoryId === parsed.repositoryId);
    return items.sort(byNewest((job) => job.createdAt)).slice(0, parsed.limit ?? 100);
  }

  async requireJob(id: string): Promise<AutomationJob> {
    const job = await this.database.collection<AutomationJob>('jobs').get(id);
    if (!job) throw AppError.notFound('Job', id);
    return job;
  }

  /** Get a job, refreshing its state from the engine when it is still active. */
  async get(id: string): Promise<AutomationJob> {
    const job = await this.requireJob(id);
    if (isTerminal(job.status) || !job.engineJobId) return job;
    return this.syncFromEngine(id, { refreshLogsWhileRunning: true });
  }

  /* --------------------------------- helpers -------------------------------- */

  private artifactDir(jobId: string): string {
    return path.join(this.runtime.layout.testResults, 'jobs', jobId);
  }

  private localArtifactPath(jobId: string, artifactName: string): string {
    return path.join(this.artifactDir(jobId), sanitizeFilename(artifactName, 'artifact'));
  }

  private async assertProject(projectId: string | null | undefined): Promise<void> {
    if (!projectId) return;
    const project = await this.database.collection<{ id: string }>('projects').get(projectId);
    if (!project) throw AppError.notFound('Project', projectId);
  }

  private async assertEnvironment(environmentId: string | null | undefined): Promise<void> {
    if (!environmentId) return;
    const environment = await this.database.collection<Environment>('environments').get(environmentId);
    if (!environment) throw AppError.notFound('Environment', environmentId);
  }

  private async requireMappedRepository(repositoryId: string): Promise<Repository> {
    const repository = await this.database.collection<Repository>('repositories').get(repositoryId);
    if (!repository) throw AppError.notFound('Repository', repositoryId);
    if (!repository.local) {
      throw new AppError(
        `Repository '${repository.name}' has no mapped local folder. Automation jobs run against a local clone — map a folder first.`,
        { code: ErrorCodes.REPOSITORY_NOT_MAPPED, status: 409, details: { repositoryId } },
      );
    }
    return repository;
  }

  /* ------------------------------- config compilation ------------------------ */

  private async compileConfig(parsed: JobCreateInput, timeoutSeconds: number): Promise<CompiledJob> {
    const kind = parsed.kind;
    if (kind === 'pytest') {
      const config: PytestJobConfig = parseOrThrow(PytestJobConfigSchema, parsed.config, 'Invalid pytest job config');
      if (parsed.repositoryId && parsed.repositoryId !== config.repositoryId) {
        throw AppError.validation('repositoryId at the top level must match config.repositoryId for pytest jobs.');
      }
      const repository = await this.requireMappedRepository(config.repositoryId);
      const repositoryPath = (repository.local as NonNullable<Repository['local']>).path;
      const engineConfig = { workingDir: config.workingDir, args: config.args, env: config.env };
      return {
        engineConfig,
        storedConfig: sanitizeConfigForStorage(kind, { repositoryId: config.repositoryId, ...engineConfig }),
        repositoryPath,
        repositoryId: repository.id,
      };
    }
    if (kind === 'custom') {
      const config: CustomJobConfig = parseOrThrow(CustomJobConfigSchema, parsed.config, 'Invalid custom job config');
      if (parsed.repositoryId && parsed.repositoryId !== config.repositoryId) {
        throw AppError.validation('repositoryId at the top level must match config.repositoryId for custom jobs.');
      }
      const repository = await this.requireMappedRepository(config.repositoryId);
      const repositoryPath = (repository.local as NonNullable<Repository['local']>).path;
      const engineConfig = { command: config.command, args: config.args, env: config.env, authorized: true };
      return {
        engineConfig,
        storedConfig: sanitizeConfigForStorage(kind, { repositoryId: config.repositoryId, ...engineConfig }),
        repositoryPath,
        repositoryId: repository.id,
      };
    }
    if (kind === 'browser') {
      const config: BrowserJobConfig = parseOrThrow(BrowserJobConfigSchema, parsed.config, 'Invalid browser job config');
      return {
        engineConfig: { ...config },
        storedConfig: sanitizeConfigForStorage(kind, config as unknown as Record<string, unknown>),
        repositoryPath: null,
        repositoryId: parsed.repositoryId ?? null,
      };
    }
    if (kind === 'mobile') {
      const config: MobileJobConfig = parseOrThrow(MobileJobConfigSchema, parsed.config, 'Invalid mobile job config');
      return {
        engineConfig: { ...config },
        storedConfig: sanitizeConfigForStorage(kind, config as unknown as Record<string, unknown>),
        repositoryPath: null,
        repositoryId: parsed.repositoryId ?? null,
      };
    }
    if (kind === 'api') {
      const config: ApiJobConfig = parseOrThrow(ApiJobConfigSchema, parsed.config, 'Invalid API job config');
      const timeoutMs = Math.min(60_000, Math.max(500, timeoutSeconds * 1000 - 500));
      let spec: EngineRequestSpec;
      if (config.collectionId || config.requestId) {
        if (!config.collectionId || !config.requestId) {
          throw AppError.validation('API jobs that reference a saved request need both collectionId and requestId.');
        }
        const collection = await this.apiTesting.requireCollection(config.collectionId);
        const request = collection.requests.find((item) => item.id === config.requestId);
        if (!request) throw AppError.notFound('API request', config.requestId);
        const variables = await this.apiTesting.resolveVariables(collection);
        const secretValues: string[] = [];
        spec = await this.apiTesting.buildJobRequest(collection, request, variables, secretValues);
      } else if (config.request) {
        const request = config.request;
        if (!request.url) throw AppError.validation('Provide config.request.url for an ad-hoc API job (or reference a saved request with collectionId + requestId).');
        const emptyVars: Record<string, string> = {};
        spec = {
          name: request.name?.trim() || 'API request',
          method: request.method ?? 'GET',
          url: interpolateVariables(request.url, emptyVars, 'API job url'),
          headers: request.headers.map((header) => ({
            ...header,
            key: interpolateVariables(header.key, emptyVars, 'API job header key'),
            value: interpolateVariables(header.value, emptyVars, 'API job header value'),
          })),
          queryParams: request.queryParams.map((param) => ({
            ...param,
            key: interpolateVariables(param.key, emptyVars, 'API job query parameter'),
            value: interpolateVariables(param.value, emptyVars, 'API job query parameter'),
          })),
          bodyType: request.bodyType,
          body: request.bodyType === 'none' ? '' : interpolateVariables(request.body ?? '', emptyVars, 'API job body'),
          auth: { type: 'none' },
          assertions: request.assertions ?? [],
        };
      } else {
        throw AppError.validation('An API job needs either collectionId + requestId or an ad-hoc request.');
      }
      return {
        engineConfig: { ...spec, timeoutMs },
        storedConfig: sanitizeConfigForStorage(kind, parsed.config),
        repositoryPath: null,
        repositoryId: parsed.repositoryId ?? null,
      };
    }
    if (kind === 'api_collection') {
      const config: ApiCollectionJobConfig = parseOrThrow(ApiCollectionJobConfigSchema, parsed.config, 'Invalid API collection job config');
      const collection = await this.apiTesting.requireCollection(config.collectionId);
      let selected = collection.requests;
      if (config.requestIds && config.requestIds.length > 0) {
        const byId = new Map(collection.requests.map((item) => [item.id, item]));
        const missing = config.requestIds.filter((requestId) => !byId.has(requestId));
        if (missing.length > 0) {
          throw AppError.validation(`These request ids do not exist in collection '${collection.name}': ${missing.join(', ')}`);
        }
        selected = config.requestIds.map((requestId) => byId.get(requestId) as (typeof collection.requests)[number]);
      }
      if (selected.length === 0) throw AppError.validation(`Collection '${collection.name}' has no requests to run.`);
      const variables = await this.apiTesting.resolveVariables(collection);
      const requests: EngineRequestSpec[] = [];
      const secretValues: string[] = [];
      for (const request of selected) {
        requests.push(await this.apiTesting.buildJobRequest(collection, request, variables, secretValues));
      }
      return {
        engineConfig: { requests, stopOnFailure: config.stopOnFailure },
        storedConfig: {
          collectionId: config.collectionId,
          ...(config.requestIds ? { requestIds: config.requestIds } : {}),
          stopOnFailure: config.stopOnFailure,
        },
        repositoryPath: null,
        repositoryId: parsed.repositoryId ?? null,
      };
    }
    throw AppError.validation(`Unsupported job kind '${String(kind)}'.`);
  }

  /* ---------------------------------- create -------------------------------- */

  async create(input: JobCreateInput): Promise<AutomationJob> {
    const parsed = parseOrThrow(JobCreateInputSchema, input, 'Invalid job');
    await this.assertProject(parsed.projectId);
    await this.assertEnvironment(parsed.environmentId);
    const settings = await this.database.document<Settings>('settings').get();
    const timeoutSeconds = parsed.timeoutSeconds ?? settings.automation.defaultTimeoutSeconds ?? 120;
    const compiled = await this.compileConfig(parsed, timeoutSeconds);
    const isolation = parsed.isolation ?? 'auto';

    // Make sure the engine is allowed to operate in this repository. Errors surface directly.
    if (compiled.repositoryPath) await this.engine.registerWorkspace(compiled.repositoryPath);

    const engineJob: EngineJob = await this.engine.submitJob({
      kind: parsed.kind,
      name: parsed.name,
      isolation,
      timeoutSeconds,
      repositoryPath: compiled.repositoryPath,
      config: compiled.engineConfig,
    });

    const now = nowIso();
    const job: AutomationJob = {
      id: newId('job'),
      engineJobId: engineJob.id,
      kind: parsed.kind,
      name: parsed.name,
      projectId: parsed.projectId ?? null,
      repositoryId: compiled.repositoryId ?? parsed.repositoryId ?? null,
      environmentId: parsed.environmentId ?? null,
      status: engineJob.status,
      isolationRequested: engineJob.isolationRequested,
      isolationUsed: engineJob.isolationUsed,
      config: compiled.storedConfig,
      summary: engineJob.summary,
      error: engineJob.error,
      exitCode: engineJob.exitCode,
      startedAt: engineJob.startedAt,
      finishedAt: engineJob.finishedAt,
      durationMs: engineJob.durationMs,
      timeoutSeconds,
      artifacts: engineJob.artifacts,
      logTail: '',
      logBytes: engineJob.logBytes,
      stdoutTruncated: engineJob.stdoutTruncated,
      createdBy: 'local-user',
      createdAt: now,
      updatedAt: now,
    };
    await this.database.collection<AutomationJob>('jobs').insert(job);
    await this.activity.record({
      type: 'job.created',
      entityType: 'job',
      entityId: job.id,
      projectId: job.projectId,
      summary: `Submitted ${parsed.kind} job '${job.name}' to the Python engine`,
      metadata: { kind: parsed.kind, engineJobId: engineJob.id, isolation },
    });
    // If the engine already reports a terminal state (e.g. instant validation failure), persist it now.
    if (isTerminal(engineJob.status)) {
      try {
        await this.applyEngineJob(job, engineJob, { fetchLogs: true, persistArtifacts: true });
      } catch (error) {
        this.logger.warn(`Post-submit sync failed for job ${job.id}: ${errorMessage(error)}`);
      }
    }
    return this.requireJob(job.id);
  }

  /* ---------------------------------- syncing -------------------------------- */

  private async fetchLogTail(engineJobId: string): Promise<{ content: string; totalBytes: number; truncated: boolean } | null> {
    try {
      let response = await this.engine.getLogs(engineJobId, 0, TAIL_FETCH_BYTES);
      const totalBytes = response.totalBytes;
      if (response.truncated && totalBytes > TAIL_FETCH_BYTES) {
        const offset = Math.max(0, totalBytes - TAIL_FETCH_BYTES);
        response = await this.engine.getLogs(engineJobId, offset, TAIL_FETCH_BYTES);
      }
      const redacted = redactSecrets(response.content).text;
      return {
        content: redacted.length > MAX_LOG_TAIL_CHARS ? redacted.slice(redacted.length - MAX_LOG_TAIL_CHARS) : redacted,
        totalBytes,
        truncated: response.truncated || redacted.length > MAX_LOG_TAIL_CHARS,
      };
    } catch (error) {
      this.logger.warn(`Could not fetch logs for engine job ${engineJobId}: ${errorMessage(error)}`);
      return null;
    }
  }

  private async persistArtifacts(jobId: string, engineJobId: string, artifacts: JobArtifact[]): Promise<void> {
    const dir = this.artifactDir(jobId);
    try {
      await fs.mkdir(dir, { recursive: true });
    } catch (error) {
      this.logger.warn(`Could not create artifact directory for job ${jobId}: ${errorMessage(error)}`);
      return;
    }
    for (const artifact of artifacts.slice(0, MAX_LOCAL_ARTIFACTS)) {
      if (artifact.size > MAX_LOCAL_ARTIFACT_BYTES) continue;
      try {
        const downloaded = await this.engine.downloadArtifact(engineJobId, artifact.name);
        const target = this.localArtifactPath(jobId, artifact.name);
        await fs.writeFile(target, downloaded.buffer);
      } catch (error) {
        this.logger.warn(`Could not persist artifact '${artifact.name}' for job ${jobId}: ${errorMessage(error)}`);
      }
    }
  }

  private terminalNotification(job: AutomationJob, previousStatus: JobStatus): void {
    // Fire-and-forget outside the critical path; never throws.
    const severity = job.status === 'succeeded' ? 'success' : job.status === 'cancelled' ? 'warning' : 'error';
    const title =
      job.status === 'succeeded'
        ? `Job succeeded: ${job.name}`
        : job.status === 'cancelled'
          ? `Job cancelled: ${job.name}`
          : job.status === 'timed_out'
            ? `Job timed out: ${job.name}`
            : job.status === 'failed'
              ? `Job failed: ${job.name}`
              : `Job error: ${job.name}`;
    const message =
      job.error ??
      job.summary?.message ??
      (job.summary?.total !== null && job.summary?.total !== undefined ? `${job.summary.passed ?? 0}/${job.summary.total} passed` : 'The job finished.');
    void this.notifications
      .create({
        type: 'automation',
        severity,
        title,
        message: truncate(message, 500),
        link: `/automation/detail?id=${job.id}`,
        metadata: { jobId: job.id, kind: job.kind, status: job.status, previousStatus },
      })
      .catch(() => undefined);
    void this.activity
      .record({
        type: `job.${job.status}`,
        entityType: 'job',
        entityId: job.id,
        projectId: job.projectId,
        summary: `${title}${job.summary?.message ? ` — ${truncate(job.summary.message, 160)}` : ''}`,
        metadata: { kind: job.kind, status: job.status, durationMs: job.durationMs },
      })
      .catch(() => undefined);
  }

  private async applyEngineJob(
    job: AutomationJob,
    engineJob: EngineJob,
    options: { fetchLogs: boolean; persistArtifacts: boolean },
  ): Promise<AutomationJob> {
    const previousStatus = job.status;
    const now = nowIso();
    const patch: Partial<AutomationJob> = {
      status: engineJob.status,
      isolationUsed: engineJob.isolationUsed,
      summary: engineJob.summary,
      error: engineJob.error,
      exitCode: engineJob.exitCode,
      startedAt: engineJob.startedAt,
      finishedAt: engineJob.finishedAt,
      durationMs: engineJob.durationMs,
      artifacts: engineJob.artifacts,
      logBytes: engineJob.logBytes,
      stdoutTruncated: engineJob.stdoutTruncated,
      updatedAt: now,
    };
    const becameTerminal = isTerminal(engineJob.status) && !isTerminal(previousStatus);
    if (options.fetchLogs && engineJob.id) {
      const tail = await this.fetchLogTail(engineJob.id);
      if (tail) {
        patch.logTail = tail.content;
        patch.logBytes = Math.max(engineJob.logBytes, tail.totalBytes);
        patch.stdoutTruncated = engineJob.stdoutTruncated || tail.truncated;
      }
    }
    const saved = await this.database.collection<AutomationJob>('jobs').update(job.id, patch);
    if (becameTerminal && options.persistArtifacts && engineJob.artifacts.length > 0 && engineJob.id) {
      await this.persistArtifacts(job.id, engineJob.id, engineJob.artifacts);
    }
    if (becameTerminal) this.terminalNotification(saved, previousStatus);
    return saved;
  }

  /**
   * Pull the latest state for one job from the engine. Engine availability problems are
   * swallowed (the persisted state is returned) so polling UIs keep working offline.
   */
  async syncFromEngine(id: string, options: { force?: boolean; refreshLogsWhileRunning?: boolean } = {}): Promise<AutomationJob> {
    const job = await this.requireJob(id);
    if (!job.engineJobId) return job;
    if (isTerminal(job.status) && !options.force) return job;
    if (this.syncing.has(id)) return job;
    this.syncing.add(id);
    try {
      let engineJob: EngineJob;
      try {
        engineJob = await this.engine.getJob(job.engineJobId);
      } catch (error) {
        if (error instanceof AppError && error.code === ErrorCodes.JOB_NOT_FOUND && !isTerminal(job.status)) {
          const now = nowIso();
          const saved = await this.database.collection<AutomationJob>('jobs').update(id, {
            status: 'error',
            error: 'The Python engine no longer knows this job. It may have restarted while the job was running — re-run the job.',
            finishedAt: now,
            updatedAt: now,
          });
          this.terminalNotification(saved, job.status);
          return saved;
        }
        if (error instanceof AppError && ERROR_TOLERANT_CODES.has(error.code)) {
          return job;
        }
        throw error;
      }
      const becameTerminal = isTerminal(engineJob.status) && !isTerminal(job.status);
      let saved = await this.applyEngineJob(job, engineJob, { fetchLogs: becameTerminal || Boolean(options.refreshLogsWhileRunning), persistArtifacts: becameTerminal });
      if (isTerminal(engineJob.status) && !isTerminal(job.status)) {
        // applyEngineJob already persisted logs/artifacts and notifications for the transition.
        saved = await this.requireJob(id);
      } else if (!isTerminal(engineJob.status) && options.refreshLogsWhileRunning) {
        // Keep the persisted tail reasonably fresh while the job is running (max ~12 KB).
        if (saved.logTail.length > 12_000) {
          saved = await this.database.collection<AutomationJob>('jobs').update(id, { logTail: saved.logTail.slice(saved.logTail.length - 12_000) });
        }
      }
      return saved;
    } finally {
      this.syncing.delete(id);
    }
  }

  /** Explicit sync endpoint (refreshes even terminal jobs; throws on engine failure). */
  async sync(id: string): Promise<AutomationJob> {
    const job = await this.requireJob(id);
    if (!job.engineJobId) return job;
    return this.syncFromEngine(id, { force: true, refreshLogsWhileRunning: true });
  }

  /* ---------------------------------- cancel --------------------------------- */

  async cancel(id: string): Promise<AutomationJob> {
    const job = await this.requireJob(id);
    if (isTerminal(job.status)) {
      throw AppError.conflict(`Job '${job.name}' has already finished (${job.status}) and cannot be cancelled.`);
    }
    if (!job.engineJobId) {
      const now = nowIso();
      const saved = await this.database.collection<AutomationJob>('jobs').update(id, {
        status: 'cancelled',
        error: 'Cancelled before the engine accepted the job.',
        finishedAt: now,
        updatedAt: now,
      });
      this.terminalNotification(saved, job.status);
      return saved;
    }
    let engineJob: EngineJob;
    try {
      engineJob = await this.engine.cancelJob(job.engineJobId);
    } catch (error) {
      if (error instanceof AppError && (error.code === 'JOB_NOT_CANCELLABLE' || error.code === ErrorCodes.JOB_NOT_FOUND)) {
        // The job may have finished just now: refresh and report accurately.
        const refreshed = await this.syncFromEngine(id, { force: true }).catch(() => job);
        throw new AppError(`Job '${job.name}' can no longer be cancelled (it is ${refreshed.status}).`, {
          code: ErrorCodes.CONFLICT,
          status: 409,
          details: { status: refreshed.status },
        });
      }
      throw error;
    }
    const saved = await this.applyEngineJob(job, engineJob, { fetchLogs: true, persistArtifacts: true });
    await this.activity.record({
      type: 'job.cancel_requested',
      entityType: 'job',
      entityId: id,
      projectId: job.projectId,
      summary: `Cancelled job '${job.name}'`,
    });
    return saved;
  }

  /* ---------------------------------- retry ---------------------------------- */

  async retry(id: string, input?: JobRetryInput): Promise<AutomationJob> {
    const parsed = parseOrThrow(JobRetryInputSchema, input ?? {}, 'Invalid retry request');
    const existing = await this.requireJob(id);
    const redactedKeys = Array.isArray(existing.config._redactedKeys) ? (existing.config._redactedKeys as unknown[]).map(String) : [];
    if (redactedKeys.length > 0 && !parsed?.config) {
      throw new AppError(
        'This job used sensitive values that were redacted before being stored (env, headers or capabilities). Provide the config again or start the job from the form.',
        { code: ErrorCodes.CONFIRMATION_REQUIRED, status: 409, details: { redactedKeys } },
      );
    }
    const config = parsed?.config ?? stripInternalKeys(existing.config);
    return this.create({
      kind: existing.kind,
      name: parsed?.name ?? existing.name,
      projectId: existing.projectId,
      repositoryId: existing.repositoryId,
      environmentId: existing.environmentId,
      isolation: existing.isolationRequested,
      timeoutSeconds: existing.timeoutSeconds,
      config,
    });
  }

  /* ---------------------------------- remove --------------------------------- */

  async remove(id: string, confirm: unknown): Promise<{ deleted: boolean; id: string }> {
    const job = await this.requireJob(id);
    requireConfirm(confirm, `Deleting job '${job.name}' removes its stored results, logs and downloaded artifacts. Pass confirm=true to proceed.`);
    await this.database.collection<AutomationJob>('jobs').remove(id);
    try {
      await fs.rm(this.artifactDir(id), { recursive: true, force: true });
    } catch {
      // Local artifact cleanup is best-effort.
    }
    await this.activity.record({
      type: 'job.deleted',
      entityType: 'job',
      entityId: id,
      projectId: job.projectId,
      summary: `Deleted job '${job.name}'`,
    });
    return { deleted: true, id };
  }

  /* ----------------------------------- logs ---------------------------------- */

  async logs(id: string, offset = 0, limit = 65_536): Promise<JobLogsView> {
    const job = await this.requireJob(id);
    const safeOffset = Math.max(0, Math.floor(Number.isFinite(offset) ? offset : 0));
    const safeLimit = Math.min(262_144, Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 65_536)));
    if (job.engineJobId) {
      try {
        const response = await this.engine.getLogs(job.engineJobId, safeOffset, safeLimit);
        return {
          jobId: job.id,
          offset: response.offset,
          totalBytes: response.totalBytes,
          content: redactSecrets(response.content).text,
          truncated: response.truncated,
          source: 'engine',
        };
      } catch (error) {
        if (!(error instanceof AppError && ERROR_TOLERANT_CODES.has(error.code))) throw error;
      }
    }
    return {
      jobId: job.id,
      offset: 0,
      totalBytes: Buffer.byteLength(job.logTail, 'utf8'),
      content: job.logTail,
      truncated: job.stdoutTruncated,
      source: 'persisted',
    };
  }

  /* --------------------------------- artifacts ------------------------------- */

  async artifact(jobId: string, name: string): Promise<{ buffer: Buffer; contentType: string; filename: string }> {
    const job = await this.requireJob(jobId);
    const artifact = job.artifacts.find((item) => item.name === name);
    if (!artifact) throw AppError.notFound('Job artifact', name);
    const localPath = this.localArtifactPath(jobId, artifact.name);
    try {
      const buffer = await fs.readFile(localPath);
      return { buffer, contentType: artifact.contentType || 'application/octet-stream', filename: sanitizeFilename(artifact.name, 'artifact') };
    } catch {
      // Not persisted locally yet: fall back to the engine.
    }
    if (!job.engineJobId) throw new AppError('The artifact is no longer available.', { code: ErrorCodes.JOB_NOT_FOUND, status: 404 });
    const downloaded = await this.engine.downloadArtifact(job.engineJobId, artifact.name);
    return {
      buffer: downloaded.buffer,
      contentType: artifact.contentType || downloaded.contentType || 'application/octet-stream',
      filename: sanitizeFilename(artifact.name, 'artifact'),
    };
  }
}

const ERROR_TOLERANT_CODES = new Set<string>([
  ErrorCodes.ENGINE_UNAVAILABLE,
  ErrorCodes.ENGINE_TIMEOUT,
  ErrorCodes.ENGINE_ERROR,
  ErrorCodes.JOB_NOT_FOUND,
]);

export { ACTIVE_JOB_STATUSES };
export type { EngineRequestSpec };
