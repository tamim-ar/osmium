import { z } from 'zod';
import { HttpUrlSchema, IdSchema, IsoTimestampSchema } from './common';

/* ------------------------------- Environments ------------------------------- */

export const EnvironmentTypeSchema = z.enum(['local', 'development', 'testing', 'staging', 'production', 'custom']);
export type EnvironmentType = z.infer<typeof EnvironmentTypeSchema>;

export const EnvironmentStatusSchema = z.enum(['unknown', 'up', 'down', 'degraded']);
export type EnvironmentStatus = z.infer<typeof EnvironmentStatusSchema>;

export const SslInfoSchema = z.object({
  valid: z.boolean(),
  expiresAt: IsoTimestampSchema.nullable().default(null),
  daysRemaining: z.number().int().nullable().default(null),
  issuer: z.string().nullable().default(null),
  subject: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
});
export type SslInfo = z.infer<typeof SslInfoSchema>;

export const MONITOR_BODY_CHECK_VALUES = ['passed', 'failed', 'skipped'] as const;
export const MonitorBodyCheckSchema = z.enum(MONITOR_BODY_CHECK_VALUES);
export type MonitorBodyCheck = z.infer<typeof MonitorBodyCheckSchema>;

export const MonitorSummarySchema = z.object({
  ok: z.boolean(),
  status: z.enum(['up', 'down', 'degraded']),
  statusCode: z.number().int().nullable().default(null),
  responseTimeMs: z.number().int().nonnegative().nullable().default(null),
  error: z.string().nullable().default(null),
  checkedAt: IsoTimestampSchema,
  ssl: SslInfoSchema.nullable().default(null),
  bodyCheck: MonitorBodyCheckSchema.default('skipped'),
});
export type MonitorSummary = z.infer<typeof MonitorSummarySchema>;

export const EnvironmentSchema = z.object({
  id: IdSchema,
  projectId: IdSchema.nullable().default(null),
  name: z.string().trim().min(1).max(120),
  type: EnvironmentTypeSchema.default('development'),
  baseUrl: HttpUrlSchema,
  healthCheckPath: z.string().max(1000).default('/'),
  method: z.enum(['GET', 'HEAD']).default('GET'),
  expectedStatus: z.number().int().min(100).max(599).default(200),
  timeoutMs: z.number().int().min(500).max(60000).default(10000),
  headers: z.record(z.string(), z.string()).default({}),
  authSecretRef: z.string().max(120).nullable().default(null),
  monitoringEnabled: z.boolean().default(false),
  /** Explicit confirmation that the user is authorized to probe this target. */
  authorized: z.boolean().default(false),
  intervalSeconds: z.number().int().min(30).max(86400).default(300),
  sslCheckEnabled: z.boolean().default(true),
  bodyContains: z.string().max(500).nullable().default(null),
  status: EnvironmentStatusSchema.default('unknown'),
  lastCheck: MonitorSummarySchema.nullable().default(null),
  consecutiveFailures: z.number().int().nonnegative().default(0),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type Environment = z.infer<typeof EnvironmentSchema>;

const envInputBase = z.object({
  projectId: IdSchema.nullable().optional(),
  name: z.string().trim().min(1).max(120),
  type: EnvironmentTypeSchema.optional(),
  baseUrl: HttpUrlSchema,
  healthCheckPath: z.string().max(1000).optional(),
  method: z.enum(['GET', 'HEAD']).optional(),
  expectedStatus: z.number().int().min(100).max(599).optional(),
  timeoutMs: z.number().int().min(500).max(60000).optional(),
  headers: z.record(z.string().max(120), z.string().max(2000)).optional(),
  authSecretRef: z.string().max(120).nullable().optional(),
  monitoringEnabled: z.boolean().optional(),
  authorized: z.boolean().optional(),
  intervalSeconds: z.number().int().min(30).max(86400).optional(),
  sslCheckEnabled: z.boolean().optional(),
  bodyContains: z.string().max(500).nullable().optional(),
});

export const EnvironmentCreateInputSchema = envInputBase;
export type EnvironmentCreateInput = z.infer<typeof EnvironmentCreateInputSchema>;

export const EnvironmentUpdateInputSchema = envInputBase.partial();
export type EnvironmentUpdateInput = z.infer<typeof EnvironmentUpdateInputSchema>;

export const EnvironmentListQuerySchema = z.object({
  projectId: z.string().optional(),
  type: EnvironmentTypeSchema.optional(),
  status: EnvironmentStatusSchema.optional(),
  search: z.string().optional(),
});
export type EnvironmentListQuery = z.infer<typeof EnvironmentListQuerySchema>;

/* -------------------------------- Monitor checks ----------------------------- */

export const MonitorCheckSchema = z.object({
  id: IdSchema,
  environmentId: IdSchema,
  projectId: IdSchema.nullable().default(null),
  checkedAt: IsoTimestampSchema,
  ok: z.boolean(),
  status: z.enum(['up', 'down', 'degraded']),
  statusCode: z.number().int().nullable().default(null),
  responseTimeMs: z.number().int().nonnegative().nullable().default(null),
  error: z.string().nullable().default(null),
  ssl: SslInfoSchema.nullable().default(null),
  bodyCheck: MonitorBodyCheckSchema.default('skipped'),
  source: z.literal('engine'),
  durationMs: z.number().int().nonnegative().default(0),
});
export type MonitorCheck = z.infer<typeof MonitorCheckSchema>;

export interface EnvironmentWithMonitoring extends Environment {
  monitoring: {
    uptimePercent: number | null;
    avgResponseTimeMs: number | null;
    checks: number;
    lastCheckedAt: string | null;
    nextCheckAt: string | null;
    stale: boolean;
    staleReason: string | null;
  };
}

/* ------------------------------- Notifications ------------------------------- */

export const NotificationTypeSchema = z.enum(['monitor', 'sync', 'automation', 'github', 'ai', 'qa', 'system', 'backup', 'defect']);
export type NotificationType = z.infer<typeof NotificationTypeSchema>;

export const NotificationSeveritySchema = z.enum(['info', 'success', 'warning', 'error']);
export type NotificationSeverity = z.infer<typeof NotificationSeveritySchema>;

export const NotificationSchema = z.object({
  id: IdSchema,
  type: NotificationTypeSchema,
  severity: NotificationSeveritySchema,
  title: z.string().min(1).max(200),
  message: z.string().max(2000).default(''),
  link: z.string().max(500).nullable().default(null),
  read: z.boolean().default(false),
  metadata: z.record(z.string(), z.unknown()).default({}),
  createdAt: IsoTimestampSchema,
});
export type Notification = z.infer<typeof NotificationSchema>;

/* --------------------------------- Activity ---------------------------------- */

export const ActivitySchema = z.object({
  id: IdSchema,
  type: z.string().min(1).max(80),
  entityType: z.string().min(1).max(60),
  entityId: z.string().min(1).max(160),
  projectId: IdSchema.nullable().default(null),
  actor: z.string().max(80).default('local-user'),
  summary: z.string().max(500),
  metadata: z.record(z.string(), z.unknown()).default({}),
  createdAt: IsoTimestampSchema,
});
export type Activity = z.infer<typeof ActivitySchema>;
