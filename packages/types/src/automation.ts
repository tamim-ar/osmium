import { z } from 'zod';
import { HttpUrlSchema, IdSchema, IsoTimestampSchema } from './common';

/* ========================================================================== */
/*                            API testing contracts                           */
/* ========================================================================== */

export const HttpMethodSchema = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
export type HttpMethod = z.infer<typeof HttpMethodSchema>;

export const KeyValueSchema = z.object({
  key: z.string().max(200).default(''),
  value: z.string().max(16000).default(''),
  enabled: z.boolean().default(true),
});
export type KeyValue = z.infer<typeof KeyValueSchema>;

export const ApiAuthTypeSchema = z.enum(['none', 'bearer', 'basic', 'api_key']);
export type ApiAuthType = z.infer<typeof ApiAuthTypeSchema>;

/**
 * Persisted auth descriptor. Secret material never lives in this object: it is stored in
 * the OS credential store under `secretRef` (bearer/API key → raw value, basic → JSON
 * `{ "username": "...", "password": "..." }`).
 */
const ApiAuthObjectSchema = z.object({
  type: ApiAuthTypeSchema.default('none'),
  secretRef: z.string().max(160).nullable().default(null),
  apiKeyName: z.string().max(120).nullable().default(null),
  apiKeyIn: z.enum(['header', 'query']).nullable().default(null),
});

export const ApiAuthSchema = ApiAuthObjectSchema.default({ type: 'none', secretRef: null, apiKeyName: null, apiKeyIn: null });
export type ApiAuth = z.infer<typeof ApiAuthSchema>;

/** Write-only auth input accepted by the API: `secretValue` is stored and then stripped. */
export const ApiAuthInputSchema = ApiAuthObjectSchema.partial().extend({
  type: ApiAuthTypeSchema.default('none'),
  secretValue: z.string().max(16000).optional(),
});
export type ApiAuthInput = z.infer<typeof ApiAuthInputSchema>;

export const ApiAssertionTypeSchema = z.enum([
  'status_in',
  'status_class',
  'response_time_under',
  'json_path_equals',
  'json_path_contains',
  'json_path_exists',
  'json_path_not_exists',
  'body_contains',
  'header_exists',
  'header_equals',
  'json_schema',
  'content_type',
]);
export type ApiAssertionType = z.infer<typeof ApiAssertionTypeSchema>;

export const ApiAssertionSchema = z.object({
  id: IdSchema,
  type: ApiAssertionTypeSchema,
  /** JSON path (`data.items.0.id`), header name, or content-type depending on the assertion. */
  target: z.string().max(500).nullable().default(null),
  expected: z.unknown().nullable().default(null),
  enabled: z.boolean().default(true),
});
export type ApiAssertion = z.infer<typeof ApiAssertionSchema>;

export const ApiBodyTypeSchema = z.enum(['none', 'json', 'raw', 'form']);
export type ApiBodyType = z.infer<typeof ApiBodyTypeSchema>;

export const ApiRequestSchema = z.object({
  id: IdSchema,
  name: z.string().trim().min(1).max(160).default('Untitled request'),
  method: HttpMethodSchema.default('GET'),
  /** May contain `{{variables}}`. */
  url: z.string().trim().min(1).max(4096),
  headers: z.array(KeyValueSchema).max(100).default([]),
  queryParams: z.array(KeyValueSchema).max(100).default([]),
  bodyType: ApiBodyTypeSchema.default('none'),
  body: z.string().max(200_000).default(''),
  auth: ApiAuthSchema,
  assertions: z.array(ApiAssertionSchema).max(60).default([]),
  description: z.string().max(2000).default(''),
});
export type ApiRequest = z.infer<typeof ApiRequestSchema>;

export const ApiVariableSchema = z.object({
  key: z.string().trim().min(1).max(100),
  value: z.string().max(4000).default(''),
  secret: z.boolean().default(false),
  secretRef: z.string().max(160).nullable().default(null),
  enabled: z.boolean().default(true),
});
export type ApiVariable = z.infer<typeof ApiVariableSchema>;

/**
 * Write-only variable input: when `secret` is true, `secretValue` is stored in the secret
 * store, replaced by `secretRef`, and never persisted in the database.
 */
export const ApiVariableInputSchema = ApiVariableSchema.extend({
  secretValue: z.string().max(16000).optional(),
});
export type ApiVariableInput = z.infer<typeof ApiVariableInputSchema>;

export const ApiCollectionSchema = z.object({
  id: IdSchema,
  name: z.string().trim().min(1).max(160),
  description: z.string().max(2000).default(''),
  variables: z.array(ApiVariableSchema).max(100).default([]),
  requests: z.array(ApiRequestSchema).max(200).default([]),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type ApiCollection = z.infer<typeof ApiCollectionSchema>;

/** Request draft used when creating/saving requests (auth may carry a write-only secret). */
export const ApiRequestDraftSchema = ApiRequestSchema.omit({ id: true }).extend({
  id: IdSchema.optional(),
  auth: ApiAuthInputSchema,
});
export type ApiRequestDraft = z.infer<typeof ApiRequestDraftSchema>;

export const ApiCollectionCreateInputSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().max(2000).optional(),
  variables: z.array(ApiVariableInputSchema).max(100).optional(),
  requests: z.array(ApiRequestDraftSchema).max(200).optional(),
});
export type ApiCollectionCreateInput = z.infer<typeof ApiCollectionCreateInputSchema>;

export const ApiCollectionUpdateInputSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(2000).optional(),
  variables: z.array(ApiVariableInputSchema).max(100).optional(),
  requests: z.array(ApiRequestDraftSchema).max(200).optional(),
});
export type ApiCollectionUpdateInput = z.infer<typeof ApiCollectionUpdateInputSchema>;

export const ApiSendInputSchema = z.object({
  /** Persist the response summary into request history under this name. */
  name: z.string().trim().max(160).optional(),
  collectionId: IdSchema.optional(),
  requestId: IdSchema.optional(),
  /** Ad-hoc request. Ignored when collectionId + requestId are provided. */
  request: ApiRequestDraftSchema.optional(),
  /** When true, the request is saved back into the collection before running. */
  save: z.boolean().optional(),
  timeoutMs: z.number().int().min(500).max(60000).optional(),
});
export type ApiSendInput = z.infer<typeof ApiSendInputSchema>;

export const ApiAssertionResultSchema = z.object({
  assertion: ApiAssertionSchema,
  passed: z.boolean(),
  message: z.string(),
  actual: z.unknown().nullable().default(null),
});
export type ApiAssertionResult = z.infer<typeof ApiAssertionResultSchema>;

export const ApiResponseSchema = z.object({
  ok: z.boolean(),
  name: z.string().nullable().default(null),
  method: HttpMethodSchema,
  /** Request URL with credentials and secret query values redacted. */
  url: z.string(),
  statusCode: z.number().int().nullable().default(null),
  statusText: z.string().default(''),
  headers: z.record(z.string(), z.string()).default({}),
  bodyText: z.string().default(''),
  bodyTruncated: z.boolean().default(false),
  bodySizeBytes: z.number().int().nonnegative().default(0),
  contentType: z.string().nullable().default(null),
  responseTimeMs: z.number().int().nonnegative().nullable().default(null),
  assertions: z.array(ApiAssertionResultSchema).default([]),
  error: z.string().nullable().default(null),
  executedAt: IsoTimestampSchema,
  durationMs: z.number().int().nonnegative().default(0),
  historyId: IdSchema.nullable().default(null),
});
export type ApiResponse = z.infer<typeof ApiResponseSchema>;

export const ApiHistoryEntrySchema = z.object({
  id: IdSchema,
  at: IsoTimestampSchema,
  name: z.string().max(160).nullable().default(null),
  method: HttpMethodSchema,
  url: z.string().max(4096),
  collectionId: IdSchema.nullable().default(null),
  statusCode: z.number().int().nullable().default(null),
  responseTimeMs: z.number().int().nonnegative().nullable().default(null),
  ok: z.boolean().default(false),
  assertionsPassed: z.number().int().nonnegative().default(0),
  assertionsFailed: z.number().int().nonnegative().default(0),
  error: z.string().max(2000).nullable().default(null),
  durationMs: z.number().int().nonnegative().default(0),
});
export type ApiHistoryEntry = z.infer<typeof ApiHistoryEntrySchema>;

/* ========================================================================== */
/*                        Automation jobs & engine contracts                  */
/* ========================================================================== */

export const JobKindSchema = z.enum(['pytest', 'browser', 'api', 'api_collection', 'mobile', 'custom']);
export type JobKind = z.infer<typeof JobKindSchema>;

export const JOB_KIND_LABELS: Record<JobKind, string> = {
  pytest: 'Pytest suite',
  browser: 'Browser test (Playwright)',
  api: 'API request test (HTTPX)',
  api_collection: 'API collection run',
  mobile: 'Mobile test (Appium)',
  custom: 'Custom command',
};

export const JobStatusSchema = z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'timed_out', 'error']);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const ACTIVE_JOB_STATUSES: JobStatus[] = ['queued', 'running'];

export const IsolationRequestSchema = z.enum(['auto', 'docker', 'local']);
export type IsolationRequest = z.infer<typeof IsolationRequestSchema>;

export const IsolationUsedSchema = z.enum(['docker', 'local_process']);
export type IsolationUsed = z.infer<typeof IsolationUsedSchema>;

export const JobCheckSchema = z.object({
  name: z.string().max(200),
  ok: z.boolean(),
  detail: z.string().max(2000).nullable().default(null),
});
export type JobCheck = z.infer<typeof JobCheckSchema>;

/** Normalized summary every engine job kind maps onto. Extra kind-specific data goes in `extra`. */
export const JobSummarySchema = z.object({
  message: z.string().nullable().default(null),
  total: z.number().int().nullable().default(null),
  passed: z.number().int().nullable().default(null),
  failed: z.number().int().nullable().default(null),
  skipped: z.number().int().nullable().default(null),
  errors: z.number().int().nullable().default(null),
  durationMs: z.number().int().nonnegative().nullable().default(null),
  url: z.string().nullable().default(null),
  statusCode: z.number().int().nullable().default(null),
  responseTimeMs: z.number().int().nonnegative().nullable().default(null),
  checks: z.array(JobCheckSchema).default([]),
  extra: z.record(z.string(), z.unknown()).default({}),
});
export type JobSummary = z.infer<typeof JobSummarySchema>;

export const JOB_ARTIFACT_KINDS = ['screenshot', 'video', 'trace', 'log', 'report', 'json', 'other'] as const;
export const JobArtifactKindSchema = z.enum(JOB_ARTIFACT_KINDS);
export type JobArtifactKind = z.infer<typeof JobArtifactKindSchema>;

export const JobArtifactSchema = z.object({
  name: z.string().min(1).max(200),
  kind: JobArtifactKindSchema,
  size: z.number().int().nonnegative(),
  contentType: z.string().max(120),
});
export type JobArtifact = z.infer<typeof JobArtifactSchema>;

export const AutomationJobSchema = z.object({
  id: IdSchema,
  engineJobId: IdSchema.nullable().default(null),
  kind: JobKindSchema,
  name: z.string().trim().min(1).max(160),
  projectId: IdSchema.nullable().default(null),
  repositoryId: IdSchema.nullable().default(null),
  environmentId: IdSchema.nullable().default(null),
  status: JobStatusSchema.default('queued'),
  isolationRequested: IsolationRequestSchema.default('auto'),
  isolationUsed: IsolationUsedSchema.nullable().default(null),
  /** Sanitized job configuration (never contains secret values). */
  config: z.record(z.string(), z.unknown()).default({}),
  summary: JobSummarySchema.nullable().default(null),
  error: z.string().max(4000).nullable().default(null),
  exitCode: z.number().int().nullable().default(null),
  startedAt: IsoTimestampSchema.nullable().default(null),
  finishedAt: IsoTimestampSchema.nullable().default(null),
  durationMs: z.number().int().nonnegative().nullable().default(null),
  timeoutSeconds: z.number().int().min(5).max(1800).default(120),
  artifacts: z.array(JobArtifactSchema).default([]),
  logTail: z.string().default(''),
  logBytes: z.number().int().nonnegative().default(0),
  stdoutTruncated: z.boolean().default(false),
  createdBy: z.string().max(80).default('local-user'),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type AutomationJob = z.infer<typeof AutomationJobSchema>;

/* ----------------------------- Per-kind configs ----------------------------- */

export const PytestJobConfigSchema = z.object({
  repositoryId: IdSchema,
  /** Optional sub-directory inside the repository (relative, no `..`). */
  workingDir: z.string().max(500).optional(),
  /** Extra pytest arguments (executed in exec form, never through a shell). */
  args: z.array(z.string().max(500)).max(50).default([]),
  env: z.record(z.string().max(100), z.string().max(2000)).default({}),
});
export type PytestJobConfig = z.infer<typeof PytestJobConfigSchema>;

export const BrowserEngineSchema = z.enum(['chromium', 'firefox', 'webkit']);
export type BrowserEngine = z.infer<typeof BrowserEngineSchema>;

export const BrowserCheckSchema = z.object({
  type: z.enum(['status', 'text_visible', 'selector_visible', 'title_contains']),
  expected: z.string().max(500),
});
export type BrowserCheck = z.infer<typeof BrowserCheckSchema>;

export const BrowserJobConfigSchema = z.object({
  url: HttpUrlSchema,
  browser: BrowserEngineSchema.default('chromium'),
  viewport: z.object({ width: z.number().int().min(200).max(4000), height: z.number().int().min(200).max(4000) }).default({ width: 1280, height: 720 }),
  waitUntil: z.enum(['load', 'domcontentloaded', 'networkidle', 'commit']).default('load'),
  timeoutMs: z.number().int().min(1000).max(120000).default(30000),
  screenshot: z.boolean().default(true),
  fullPageScreenshot: z.boolean().default(true),
  video: z.boolean().default(false),
  captureConsoleErrors: z.boolean().default(true),
  captureFailedRequests: z.boolean().default(true),
  checks: z.array(BrowserCheckSchema).max(20).default([]),
  headers: z.array(z.object({ key: z.string().max(200), value: z.string().max(4000), enabled: z.boolean().default(true) })).max(30).default([]),
});
export type BrowserJobConfig = z.infer<typeof BrowserJobConfigSchema>;

export const ApiJobConfigSchema = z.object({
  /** Saved collection request to execute (secrets resolved server-side at run time). */
  collectionId: IdSchema.optional(),
  requestId: IdSchema.optional(),
  /** Ad-hoc request; method and url are required when no saved request is referenced. */
  request: z
    .object({
      name: z.string().max(160).optional(),
      method: HttpMethodSchema.optional(),
      url: z.string().trim().max(4096).optional(),
      headers: z.array(KeyValueSchema).max(100).default([]),
      queryParams: z.array(KeyValueSchema).max(100).default([]),
      bodyType: ApiBodyTypeSchema.default('none'),
      body: z.string().max(200_000).default(''),
      assertions: z.array(ApiAssertionSchema).max(60).default([]),
    })
    .optional(),
});
export type ApiJobConfig = z.infer<typeof ApiJobConfigSchema>;

export const ApiCollectionJobConfigSchema = z.object({
  collectionId: IdSchema,
  requestIds: z.array(IdSchema).max(200).optional(),
  stopOnFailure: z.boolean().default(false),
});
export type ApiCollectionJobConfig = z.infer<typeof ApiCollectionJobConfigSchema>;

export const MobileLocatorUsingSchema = z.enum(['accessibility id', 'id', 'xpath', 'class name', 'name', 'uiautomator']);
export type MobileLocatorUsing = z.infer<typeof MobileLocatorUsingSchema>;

export const MobileActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('findAndClick'), using: MobileLocatorUsingSchema, value: z.string().min(1).max(1000), timeoutMs: z.number().int().min(100).max(120000).optional() }),
  z.object({ type: z.literal('sendKeys'), using: MobileLocatorUsingSchema, value: z.string().min(1).max(1000), text: z.string().max(2000), clearFirst: z.boolean().optional() }),
  z.object({ type: z.literal('assertText'), using: MobileLocatorUsingSchema, value: z.string().min(1).max(1000), expected: z.string().max(1000) }),
  z.object({ type: z.literal('isDisplayed'), using: MobileLocatorUsingSchema, value: z.string().min(1).max(1000), expect: z.boolean().default(true) }),
  z.object({ type: z.literal('screenshot'), name: z.string().max(100).optional() }),
  z.object({ type: z.literal('wait'), ms: z.number().int().min(0).max(60000) }),
]);
export type MobileAction = z.infer<typeof MobileActionSchema>;

export const MobileJobConfigSchema = z.object({
  serverUrl: HttpUrlSchema,
  capabilities: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  actions: z.array(MobileActionSchema).max(100).default([]),
  screenshotOnFailure: z.boolean().default(true),
});
export type MobileJobConfig = z.infer<typeof MobileJobConfigSchema>;

export const CustomCommandSchema = z.enum(['pytest', 'python', 'node', 'pnpm', 'npm', 'npx']);
export type CustomCommand = z.infer<typeof CustomCommandSchema>;

export const CustomJobConfigSchema = z.object({
  repositoryId: IdSchema,
  command: CustomCommandSchema,
  args: z.array(z.string().max(500)).max(50).default([]),
  /** Must be explicitly true: proves the user authorized running this command. */
  authorized: z.literal(true),
  env: z.record(z.string().max(100), z.string().max(2000)).default({}),
});
export type CustomJobConfig = z.infer<typeof CustomJobConfigSchema>;

export const JobCreateInputSchema = z.object({
  kind: JobKindSchema,
  name: z.string().trim().min(1).max(160),
  projectId: IdSchema.nullable().optional(),
  repositoryId: IdSchema.nullable().optional(),
  environmentId: IdSchema.nullable().optional(),
  isolation: IsolationRequestSchema.optional(),
  timeoutSeconds: z.number().int().min(5).max(1800).optional(),
  config: z.record(z.string(), z.unknown()),
});
export type JobCreateInput = z.infer<typeof JobCreateInputSchema>;

export const JobListQuerySchema = z.object({
  kind: JobKindSchema.optional(),
  status: JobStatusSchema.optional(),
  projectId: z.string().optional(),
  repositoryId: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type JobListQuery = z.infer<typeof JobListQuerySchema>;

/* ------------------------------ Engine contracts ---------------------------- */

export const EngineCapabilitySchema = z.object({
  available: z.boolean(),
  version: z.string().nullable().default(null),
  detail: z.string().nullable().default(null),
});
export type EngineCapability = z.infer<typeof EngineCapabilitySchema>;

export const EngineHealthSchema = z.object({
  status: z.literal('ok'),
  service: z.literal('osmium-python-engine'),
  version: z.string(),
  time: IsoTimestampSchema,
  uptimeSeconds: z.number().nonnegative(),
  capabilities: z.record(z.string(), EngineCapabilitySchema),
  activeJobs: z.number().int().nonnegative(),
  queuedJobs: z.number().int().nonnegative(),
});
export type EngineHealth = z.infer<typeof EngineHealthSchema>;

export const EngineJobSchema = z.object({
  id: IdSchema,
  kind: JobKindSchema,
  name: z.string(),
  status: JobStatusSchema,
  isolationRequested: IsolationRequestSchema,
  isolationUsed: IsolationUsedSchema.nullable(),
  createdAt: IsoTimestampSchema,
  startedAt: IsoTimestampSchema.nullable(),
  finishedAt: IsoTimestampSchema.nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  exitCode: z.number().int().nullable(),
  error: z.string().nullable(),
  summary: JobSummarySchema.nullable(),
  artifacts: z.array(JobArtifactSchema),
  logBytes: z.number().int().nonnegative(),
  stdoutTruncated: z.boolean(),
  timeoutSeconds: z.number().int(),
  queuePosition: z.number().int().nullable().optional(),
});
export type EngineJob = z.infer<typeof EngineJobSchema>;
