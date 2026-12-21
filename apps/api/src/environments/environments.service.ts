import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import {
  EnvironmentCreateInputSchema,
  EnvironmentUpdateInputSchema,
  MonitorSummarySchema,
  type Environment,
  type EnvironmentCreateInput,
  type EnvironmentListQuery,
  type EnvironmentUpdateInput,
  type EnvironmentWithMonitoring,
  type MonitorCheck,
  type MonitorSummary,
  type Settings,
} from '@osmium/types';
import { AppError, ErrorCodes, errorMessage, newId, nowIso } from '@osmium/shared';
import { DatabaseService } from '../database/database.module';
import { ActivityService, NotificationsService } from '../activity/activity.module';
import { SecretStoreService } from '../secrets/secret-store.service';
import { EngineClientService } from '../engine/engine.client';
import { RUNTIME_CONFIG, type RuntimeConfig } from '../runtime/runtime.config';
import { parseOrThrow, requireConfirm } from '../common/zod';
import { byNewest, byOldest, round } from '../common/helpers';

export function joinUrl(baseUrl: string, healthPath: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const path = (healthPath || '').trim();
  if (!path || path === '/') return `${base}/`;
  if (/^https?:\/\//i.test(path)) return path;
  return `${base}/${path.replace(/^\/+/, '')}`;
}

/** Build the display/execution URL for an environment (also used by the scheduler). */
export function environmentTargetUrl(env: Pick<Environment, 'baseUrl' | 'healthCheckPath'>): string {
  return joinUrl(env.baseUrl, env.healthCheckPath);
}

@Injectable()
export class EnvironmentsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Monitoring');
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(
    private readonly database: DatabaseService,
    private readonly activity: ActivityService,
    private readonly notifications: NotificationsService,
    private readonly secrets: SecretStoreService,
    private readonly engine: EngineClientService,
    @Inject(RUNTIME_CONFIG) private readonly runtime: RuntimeConfig,
  ) {}

  /* ------------------------------- scheduler ------------------------------- */

  onModuleInit(): void {
    if (this.runtime.schedulerDisabled || this.runtime.env.OSMIUM_MONITORING_SCHEDULER === 'off') {
      this.logger.log('Monitoring scheduler is disabled for this process.');
      return;
    }
    // Tick frequently enough to honour the smallest configurable interval; each tick reads settings.
    this.timer = setInterval(() => {
      void this.tick();
    }, 5000);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Run one scheduler pass: check due, enabled and authorized environments. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const settings = await this.database.document<Settings>('settings').get();
      if (!settings.monitoring.schedulerEnabled) return;
      const environments = await this.database.collection<Environment>('environments').list();
      const now = Date.now();
      for (const env of environments) {
        if (!env.monitoringEnabled || !env.authorized) continue;
        const last = env.lastCheck?.checkedAt ? Date.parse(env.lastCheck.checkedAt) : 0;
        if (last && now - last < env.intervalSeconds * 1000) continue;
        try {
          await this.runCheck(env.id, 'scheduler');
        } catch (error) {
          this.logger.warn(`Scheduled check for '${env.name}' failed to run: ${errorMessage(error)}`);
        }
        if (!this.isRunning()) return;
      }
    } catch (error) {
      this.logger.warn(`Monitoring scheduler tick failed: ${errorMessage(error)}`);
    } finally {
      this.ticking = false;
    }
  }

  private isRunning(): boolean {
    return this.timer !== null;
  }

  /* ---------------------------------- CRUD ---------------------------------- */

  private async assertProject(projectId: string | null | undefined): Promise<void> {
    if (!projectId) return;
    const project = await this.database.collection<{ id: string }>('projects').get(projectId);
    if (!project) throw new AppError(`Project '${projectId}' was not found.`, { code: ErrorCodes.NOT_FOUND, status: 404 });
  }

  private enrich(env: Environment, checks: MonitorCheck[], settings: Settings): EnvironmentWithMonitoring {
    const own = checks
      .filter((check) => check.environmentId === env.id)
      .sort(byNewest((check) => check.checkedAt))
      .slice(0, Math.max(20, settings.monitoring.retentionChecksPerEnvironment));
    const total = own.length;
    const upCount = own.filter((check) => check.ok || check.status === 'up').length;
    const responseTimes = own.map((check) => check.responseTimeMs).filter((value): value is number => typeof value === 'number');
    const lastCheckedAt = env.lastCheck?.checkedAt ?? own[0]?.checkedAt ?? null;
    const enabled = settings.monitoring.schedulerEnabled && !this.runtime.env.OSMIUM_MONITORING_SCHEDULER?.match(/^(off|0|false)$/i);
    let nextCheckAt: string | null = null;
    let stale = false;
    let staleReason: string | null = null;
    if (env.monitoringEnabled && env.authorized && enabled) {
      const base = lastCheckedAt ? Date.parse(lastCheckedAt) : Date.parse(env.createdAt);
      nextCheckAt = new Date(base + env.intervalSeconds * 1000).toISOString();
      if (lastCheckedAt) {
        const age = Date.now() - Date.parse(lastCheckedAt);
        if (age > env.intervalSeconds * 1000 * 2.5 + 60_000) {
          stale = true;
          staleReason = `No check has completed for ${Math.round(age / 60000)} minute(s); the scheduler may not be running.`;
        }
      }
    } else if (env.monitoringEnabled && !env.authorized) {
      staleReason = 'Monitoring is enabled but probing this target has not been authorized.';
    }
    return {
      ...env,
      monitoring: {
        uptimePercent: total > 0 ? round((upCount / total) * 100, 2) : null,
        avgResponseTimeMs: responseTimes.length > 0 ? Math.round(responseTimes.reduce((sum, value) => sum + value, 0) / responseTimes.length) : null,
        checks: total,
        lastCheckedAt,
        nextCheckAt,
        stale,
        staleReason,
      },
    };
  }

  async list(query: EnvironmentListQuery = {}): Promise<EnvironmentWithMonitoring[]> {
    const [all, checks, settings] = await Promise.all([
      this.database.collection<Environment>('environments').list(),
      this.database.collection<MonitorCheck>('monitor-checks').list(),
      this.database.document<Settings>('settings').get(),
    ]);
    let items = all;
    if (query.projectId) items = items.filter((env) => env.projectId === query.projectId);
    if (query.type) items = items.filter((env) => env.type === query.type);
    if (query.status) items = items.filter((env) => env.status === query.status);
    const needle = query.search?.trim().toLowerCase();
    if (needle) items = items.filter((env) => `${env.name} ${env.baseUrl} ${env.type}`.toLowerCase().includes(needle));
    return items.sort(byNewest((env) => env.updatedAt)).map((env) => this.enrich(env, checks, settings));
  }

  async requireEnvironment(id: string): Promise<Environment> {
    const env = await this.database.collection<Environment>('environments').get(id);
    if (!env) throw AppError.notFound('Environment', id);
    return env;
  }

  async get(id: string): Promise<EnvironmentWithMonitoring> {
    const env = await this.requireEnvironment(id);
    const [checks, settings] = await Promise.all([
      this.database.collection<MonitorCheck>('monitor-checks').list(),
      this.database.document<Settings>('settings').get(),
    ]);
    return this.enrich(env, checks, settings);
  }

  async create(input: EnvironmentCreateInput): Promise<EnvironmentWithMonitoring> {
    const parsed = parseOrThrow(EnvironmentCreateInputSchema, input, 'Invalid environment');
    await this.assertProject(parsed.projectId ?? null);
    if (parsed.monitoringEnabled && parsed.authorized !== true) {
      throw AppError.validation('Enabling monitoring requires confirming that you are authorized to probe this target (authorized=true).');
    }
    if (parsed.authSecretRef) await this.secrets.get(parsed.authSecretRef).then((value) => {
      if (value === null) throw AppError.validation(`Secret '${parsed.authSecretRef}' was not found in the credential store.`);
    });
    const now = nowIso();
    const env: Environment = {
      id: newId('env'),
      projectId: parsed.projectId ?? null,
      name: parsed.name,
      type: parsed.type ?? 'development',
      baseUrl: parsed.baseUrl.replace(/\/+$/, '') || parsed.baseUrl,
      healthCheckPath: parsed.healthCheckPath ?? '/',
      method: parsed.method ?? 'GET',
      expectedStatus: parsed.expectedStatus ?? 200,
      timeoutMs: parsed.timeoutMs ?? 10000,
      headers: parsed.headers ?? {},
      authSecretRef: parsed.authSecretRef ?? null,
      monitoringEnabled: parsed.monitoringEnabled ?? false,
      authorized: parsed.authorized ?? false,
      intervalSeconds: parsed.intervalSeconds ?? 300,
      sslCheckEnabled: parsed.sslCheckEnabled ?? true,
      bodyContains: parsed.bodyContains ?? null,
      status: 'unknown',
      lastCheck: null,
      consecutiveFailures: 0,
      createdAt: now,
      updatedAt: now,
    };
    await this.database.collection<Environment>('environments').insert(env);
    await this.activity.record({
      type: 'environment.created',
      entityType: 'environment',
      entityId: env.id,
      projectId: env.projectId,
      summary: `Created environment '${env.name}' (${env.baseUrl})`,
    });
    return this.get(env.id);
  }

  async update(id: string, input: EnvironmentUpdateInput): Promise<EnvironmentWithMonitoring> {
    const patch = parseOrThrow(EnvironmentUpdateInputSchema, input, 'Invalid environment update');
    const existing = await this.requireEnvironment(id);
    if (patch.projectId !== undefined) await this.assertProject(patch.projectId);
    const nextMonitoringEnabled = patch.monitoringEnabled ?? existing.monitoringEnabled;
    const nextAuthorized = patch.authorized ?? existing.authorized;
    if (nextMonitoringEnabled && !existing.monitoringEnabled && !nextAuthorized) {
      throw AppError.validation('Enabling monitoring requires confirming that you are authorized to probe this target (authorized=true).');
    }
    if (patch.authSecretRef) {
      const secret = await this.secrets.get(patch.authSecretRef);
      if (secret === null) throw AppError.validation(`Secret '${patch.authSecretRef}' was not found in the credential store.`);
    }
    const targetChanged = (patch.baseUrl !== undefined && patch.baseUrl.replace(/\/+$/, '') !== existing.baseUrl) || (patch.healthCheckPath !== undefined && patch.healthCheckPath !== existing.healthCheckPath) || (patch.method !== undefined && patch.method !== existing.method);
    const updated: Environment = {
      ...existing,
      ...(patch.projectId !== undefined ? { projectId: patch.projectId } : {}),
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.type !== undefined ? { type: patch.type } : {}),
      ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl.replace(/\/+$/, '') || patch.baseUrl } : {}),
      ...(patch.healthCheckPath !== undefined ? { healthCheckPath: patch.healthCheckPath } : {}),
      ...(patch.method !== undefined ? { method: patch.method } : {}),
      ...(patch.expectedStatus !== undefined ? { expectedStatus: patch.expectedStatus } : {}),
      ...(patch.timeoutMs !== undefined ? { timeoutMs: patch.timeoutMs } : {}),
      ...(patch.headers !== undefined ? { headers: patch.headers } : {}),
      ...(patch.authSecretRef !== undefined ? { authSecretRef: patch.authSecretRef } : {}),
      monitoringEnabled: nextMonitoringEnabled,
      authorized: nextAuthorized,
      ...(patch.intervalSeconds !== undefined ? { intervalSeconds: patch.intervalSeconds } : {}),
      ...(patch.sslCheckEnabled !== undefined ? { sslCheckEnabled: patch.sslCheckEnabled } : {}),
      ...(patch.bodyContains !== undefined ? { bodyContains: patch.bodyContains } : {}),
      updatedAt: nowIso(),
    };
    if (targetChanged) {
      updated.status = 'unknown';
      updated.lastCheck = null;
      updated.consecutiveFailures = 0;
    }
    await this.database.collection<Environment>('environments').update(id, updated);
    await this.activity.record({
      type: 'environment.updated',
      entityType: 'environment',
      entityId: id,
      projectId: updated.projectId,
      summary: `Updated environment '${updated.name}'`,
      metadata: { fields: Object.keys(patch) },
    });
    return this.get(id);
  }

  async remove(id: string, confirm: unknown): Promise<{ deleted: boolean; id: string; removedChecks: number }> {
    const existing = await this.requireEnvironment(id);
    requireConfirm(confirm, 'Deleting an environment and its check history is permanent and requires explicit confirmation (confirm=true).');
    let removedChecks = 0;
    await this.database.transaction(['environments', 'monitor-checks'], (tx) => {
      const checks = tx.collection<MonitorCheck>('monitor-checks');
      const all = checks.getAll();
      const keep = all.filter((check) => check.environmentId !== id);
      removedChecks = all.length - keep.length;
      if (removedChecks > 0) checks.setAll(keep);
      tx.collection<Environment>('environments').remove(id);
    });
    await this.activity.record({
      type: 'environment.deleted',
      entityType: 'environment',
      entityId: id,
      projectId: existing.projectId,
      summary: `Deleted environment '${existing.name}'`,
    });
    return { deleted: true, id, removedChecks };
  }

  /* -------------------------------- monitoring ------------------------------- */

  async checks(environmentId: string, limit = 50): Promise<MonitorCheck[]> {
    await this.requireEnvironment(environmentId);
    const items = await this.database.collection<MonitorCheck>('monitor-checks').list();
    return items
      .filter((check) => check.environmentId === environmentId)
      .sort(byNewest((check) => check.checkedAt))
      .slice(0, Math.min(500, Math.max(1, limit)));
  }

  private parseSummary(raw: Record<string, unknown>, durationMs: number): MonitorSummary {
    const candidate = { ...raw, durationMs };
    const parsed = MonitorSummarySchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
    const status = raw.status === 'up' || raw.status === 'down' || raw.status === 'degraded' ? raw.status : 'down';
    return {
      ok: Boolean(raw.ok),
      status,
      statusCode: typeof raw.statusCode === 'number' ? raw.statusCode : null,
      responseTimeMs: typeof raw.responseTimeMs === 'number' ? raw.responseTimeMs : null,
      error: typeof raw.error === 'string' ? raw.error : 'Engine returned an unexpected monitoring response.',
      checkedAt: typeof raw.checkedAt === 'string' ? raw.checkedAt : nowIso(),
      ssl: null,
      bodyCheck: raw.bodyCheck === 'passed' || raw.bodyCheck === 'failed' ? raw.bodyCheck : 'skipped',
    };
  }

  /** Run one monitoring check through the Python engine and persist the result. */
  async runCheck(id: string, trigger: 'manual' | 'scheduler' = 'manual'): Promise<{ environment: EnvironmentWithMonitoring; check: MonitorCheck }> {
    const env = await this.requireEnvironment(id);
    if (!env.authorized) {
      throw AppError.validation('Monitoring requires explicit authorization confirmation for this target. Edit the environment and confirm you are authorized to probe it.');
    }
    if (env.authSecretRef) {
      const secret = await this.secrets.get(env.authSecretRef);
      if (secret === null) throw AppError.validation(`Secret '${env.authSecretRef}' referenced by this environment was not found in the credential store.`);
      const hasAuth = Object.keys(env.headers).some((key) => key.toLowerCase() === 'authorization');
      if (!hasAuth) env.headers = { ...env.headers, Authorization: `Bearer ${secret}` };
    }
    const url = environmentTargetUrl(env);
    const started = Date.now();
    const raw = await this.engine.monitoringCheck({
      url,
      method: env.method,
      headers: env.headers,
      timeoutMs: env.timeoutMs,
      expectedStatus: env.expectedStatus,
      bodyContains: env.bodyContains,
      sslCheck: env.sslCheckEnabled,
      authorized: true,
    });
    const durationMs = Date.now() - started;
    const summary = this.parseSummary(raw, durationMs);
    const check: MonitorCheck = {
      id: newId('chk'),
      environmentId: env.id,
      projectId: env.projectId,
      checkedAt: summary.checkedAt || nowIso(),
      ok: summary.ok,
      status: summary.status,
      statusCode: summary.statusCode,
      responseTimeMs: summary.responseTimeMs,
      error: summary.error,
      ssl: summary.ssl,
      bodyCheck: summary.bodyCheck,
      source: 'engine',
      durationMs,
    };
    const settings = await this.database.document<Settings>('settings').get();
    const previousStatus = env.status;
    let transition: { previous: Environment['status']; next: Environment['status'] } | null = null;
    await this.database.transaction(['environments', 'monitor-checks'], (tx) => {
      const environments = tx.collection<Environment>('environments');
      const current = environments.get(env.id);
      if (!current) throw AppError.notFound('Environment', env.id);
      current.status = summary.status;
      current.lastCheck = summary;
      current.consecutiveFailures = summary.ok ? 0 : current.consecutiveFailures + 1;
      current.updatedAt = nowIso();
      const checks = tx.collection<MonitorCheck>('monitor-checks');
      checks.insert(check);
      // Retention: keep at most N checks per environment.
      const forEnv = checks.getAll().filter((item) => item.environmentId === env.id).sort(byOldest((item) => item.checkedAt));
      const max = settings.monitoring.retentionChecksPerEnvironment;
      if (forEnv.length > max) {
        const excess = new Set(forEnv.slice(0, forEnv.length - max).map((item) => item.id));
        checks.setAll(checks.getAll().filter((item) => !excess.has(item.id)));
      }
      if (previousStatus !== summary.status) transition = { previous: previousStatus, next: summary.status };
      return null;
    });
    if (transition && (summary.status === 'down' || (transition as { previous: Environment['status']; next: Environment['status'] }).previous === 'down')) {
      const t = transition as { previous: Environment['status']; next: Environment['status'] };
      if (t.next === 'down' && t.previous !== 'down') {
        await this.notifications.create({
          type: 'monitor',
          severity: 'error',
          title: `Environment down: ${env.name}`,
          message: summary.error || `The health check returned ${summary.statusCode ?? 'no response'} (expected ${env.expectedStatus}).`,
          link: `/environments/detail?id=${env.id}`,
          metadata: { environmentId: env.id, statusCode: summary.statusCode, trigger },
        });
        await this.activity.record({
          type: 'environment.down',
          entityType: 'environment',
          entityId: env.id,
          projectId: env.projectId,
          summary: `Environment '${env.name}' is down`,
          metadata: { statusCode: summary.statusCode, error: summary.error },
        });
      } else if (t.next === 'up' && t.previous === 'down') {
        await this.notifications.create({
          type: 'monitor',
          severity: 'success',
          title: `Environment recovered: ${env.name}`,
          message: `The health check is passing again (${summary.statusCode ?? 'ok'}, ${summary.responseTimeMs ?? '–'} ms).`,
          link: `/environments/detail?id=${env.id}`,
          metadata: { environmentId: env.id, statusCode: summary.statusCode, trigger },
        });
        await this.activity.record({
          type: 'environment.recovered',
          entityType: 'environment',
          entityId: env.id,
          projectId: env.projectId,
          summary: `Environment '${env.name}' recovered`,
        });
      }
    }
    return { environment: await this.get(env.id), check };
  }
}
