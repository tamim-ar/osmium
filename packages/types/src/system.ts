import { z } from 'zod';
import { EngineHealthSchema } from './automation';
import { ActivitySchema, NotificationSchema, type Activity, type Notification } from './monitoring';
import { AiStatusSchema } from './ai';

/* ========================================================================== */
/*                                  Settings                                  */
/* ========================================================================== */

export const ThemeSchema = z.enum(['dark', 'light', 'system']);
export type Theme = z.infer<typeof ThemeSchema>;

export const AiSettingsSchema = z.object({
  defaultModel: z.string().min(1).max(120),
  models: z.array(z.string().min(1).max(120)).min(1).max(30),
  temperature: z.number().min(0).max(2),
  maxTokens: z.number().int().min(64).max(32768),
  /** Glob patterns (relative to repository root) excluded from AI context. */
  contextExclusions: z.array(z.string().max(200)).max(100),
  redactionEnabled: z.boolean(),
});
export type AiSettings = z.infer<typeof AiSettingsSchema>;

export const GithubSettingsSchema = z.object({
  /** OAuth App / GitHub App client ID used for the device flow. */
  clientId: z.string().max(120),
});
export type GithubSettings = z.infer<typeof GithubSettingsSchema>;

export const EngineSettingsSchema = z.object({
  url: z.string().max(300),
  requestTimeoutMs: z.number().int().min(1000).max(120000),
});
export type EngineSettings = z.infer<typeof EngineSettingsSchema>;

export const DatabaseSettingsSchema = z.object({
  backupRetention: z.number().int().min(1).max(100),
  minBackupIntervalMs: z.number().int().min(0).max(86_400_000),
});
export type DatabaseSettings = z.infer<typeof DatabaseSettingsSchema>;

export const MonitoringSettingsSchema = z.object({
  schedulerEnabled: z.boolean(),
  tickSeconds: z.number().int().min(5).max(300),
  retentionChecksPerEnvironment: z.number().int().min(10).max(5000),
});
export type MonitoringSettings = z.infer<typeof MonitoringSettingsSchema>;

export const AutomationSettingsSchema = z.object({
  maxConcurrentJobs: z.number().int().min(1).max(8),
  defaultTimeoutSeconds: z.number().int().min(5).max(1800),
  allowLocalProcessFallback: z.boolean(),
});
export type AutomationSettings = z.infer<typeof AutomationSettingsSchema>;

export const SecuritySettingsSchema = z.object({
  /** Random per-install salt used to hash pairing codes. Not a credential. */
  pairingSalt: z.string().min(8).max(200),
  auditRetention: z.number().int().min(100).max(100_000),
});
export type SecuritySettings = z.infer<typeof SecuritySettingsSchema>;

export const OnboardingSettingsSchema = z.object({
  completed: z.boolean(),
  dismissedHints: z.array(z.string().max(80)).max(50),
});
export type OnboardingSettings = z.infer<typeof OnboardingSettingsSchema>;

export const RepositoriesSettingsSchema = z.object({
  /** Default root folder on disk where local repositories live. */
  defaultRoot: z.string().trim().max(1024).default(''),
});
export type RepositoriesSettings = z.infer<typeof RepositoriesSettingsSchema>;

export const SettingsSchema = z.object({
  workspaceName: z.string().trim().min(1).max(80),
  theme: ThemeSchema,
  ai: AiSettingsSchema,
  github: GithubSettingsSchema,
  repositories: RepositoriesSettingsSchema.default({ defaultRoot: '' }),
  engine: EngineSettingsSchema,
  database: DatabaseSettingsSchema,
  monitoring: MonitoringSettingsSchema,
  automation: AutomationSettingsSchema,
  security: SecuritySettingsSchema,
  onboarding: OnboardingSettingsSchema,
  updatedAt: z.string().min(1),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const SettingsUpdateInputSchema = z.object({
  workspaceName: z.string().trim().min(1).max(80).optional(),
  theme: ThemeSchema.optional(),
  ai: AiSettingsSchema.partial().optional(),
  github: GithubSettingsSchema.partial().optional(),
  repositories: RepositoriesSettingsSchema.partial().optional(),
  engine: EngineSettingsSchema.partial().optional(),
  database: DatabaseSettingsSchema.partial().optional(),
  monitoring: MonitoringSettingsSchema.partial().optional(),
  automation: AutomationSettingsSchema.partial().optional(),
  onboarding: OnboardingSettingsSchema.partial().optional(),
});
export type SettingsUpdateInput = z.infer<typeof SettingsUpdateInputSchema>;

export const GithubAccountSchema = z.object({
  login: z.string(),
  id: z.number().int(),
  name: z.string().nullable().default(null),
  avatarUrl: z.string().nullable().default(null),
  htmlUrl: z.string().nullable().default(null),
  tokenType: z.enum(['oauth', 'pat']),
  connectedAt: z.string(),
  scopes: z.array(z.string()).default([]),
});
export type GithubAccount = z.infer<typeof GithubAccountSchema>;

/** Singleton `integrations` document. Secret material is never stored here. */
export const IntegrationsDocSchema = z.object({
  github: GithubAccountSchema.nullable().default(null),
  updatedAt: z.string().min(1),
});
export type IntegrationsDoc = z.infer<typeof IntegrationsDocSchema>;

/** Settings representation returned by the API: install-internal salt is stripped. */
export const PublicSettingsSchema = SettingsSchema.omit({ security: true }).extend({
  security: SecuritySettingsSchema.omit({ pairingSalt: true }),
});
export type PublicSettings = z.infer<typeof PublicSettingsSchema>;

export const SecretsListSchema = z.object({
  backend: z.object({ name: z.string(), description: z.string(), secure: z.boolean() }),
  keys: z.array(z.object({ name: z.string(), backend: z.string().nullable().default(null), updatedAt: z.string().nullable().default(null) })),
});
export type SecretsList = z.infer<typeof SecretsListSchema>;

/* ========================================================================== */
/*                                  GitHub                                    */
/* ========================================================================== */

export const GithubUserSchema = z.object({
  login: z.string(),
  id: z.number().int(),
  name: z.string().nullable().default(null),
  avatarUrl: z.string().nullable().default(null),
  htmlUrl: z.string().nullable().default(null),
});
export type GithubUser = z.infer<typeof GithubUserSchema>;

export const GithubIntegrationStatusSchema = z.object({
  connected: z.boolean(),
  login: z.string().nullable().default(null),
  name: z.string().nullable().default(null),
  avatarUrl: z.string().nullable().default(null),
  htmlUrl: z.string().nullable().default(null),
  tokenType: z.enum(['oauth', 'pat']).nullable().default(null),
  connectedAt: z.string().nullable().default(null),
  clientIdConfigured: z.boolean().default(false),
  clientIdSource: z.enum(['settings', 'environment', 'none']).default('none'),
  scopes: z.array(z.string()).default([]),
  rateLimit: z
    .object({ limit: z.number().int(), remaining: z.number().int(), resetAt: z.string().nullable(), resource: z.string().nullable() })
    .nullable()
    .default(null),
  message: z.string().nullable().default(null),
});
export type GithubIntegrationStatus = z.infer<typeof GithubIntegrationStatusSchema>;

export const GithubDeviceStartResultSchema = z.object({
  userCode: z.string(),
  verificationUri: z.string(),
  expiresIn: z.number().int(),
  interval: z.number().int(),
});
export type GithubDeviceStartResult = z.infer<typeof GithubDeviceStartResultSchema>;

export const GithubDevicePollResultSchema = z.object({
  status: z.enum(['pending', 'slow_down', 'success', 'expired', 'denied', 'error']),
  message: z.string().nullable().default(null),
  interval: z.number().int().nullable().default(null),
  login: z.string().nullable().default(null),
});
export type GithubDevicePollResult = z.infer<typeof GithubDevicePollResultSchema>;

export const GithubPatConnectInputSchema = z.object({
  token: z.string().trim().min(20).max(500).regex(/^[A-Za-z0-9_]+$/, 'Token contains invalid characters'),
});
export type GithubPatConnectInput = z.infer<typeof GithubPatConnectInputSchema>;

export const GithubRepoListItemSchema = z.object({
  id: z.number().int(),
  fullName: z.string(),
  name: z.string(),
  owner: z.string(),
  private: z.boolean(),
  description: z.string().nullable(),
  language: z.string().nullable(),
  defaultBranch: z.string(),
  stars: z.number().int(),
  forks: z.number().int(),
  openIssues: z.number().int(),
  pushedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  htmlUrl: z.string(),
  archived: z.boolean(),
  importedRepositoryId: z.string().nullable(),
});
export type GithubRepoListItem = z.infer<typeof GithubRepoListItemSchema>;

export const GithubBranchSchema = z.object({
  name: z.string(),
  protected: z.boolean().default(false),
  sha: z.string(),
  commitMessage: z.string().nullable().default(null),
  commitDate: z.string().nullable().default(null),
});
export type GithubBranch = z.infer<typeof GithubBranchSchema>;

export const GithubCommitSchema = z.object({
  sha: z.string(),
  shortSha: z.string(),
  message: z.string(),
  subject: z.string(),
  authorName: z.string(),
  authorLogin: z.string().nullable().default(null),
  authorAvatarUrl: z.string().nullable().default(null),
  date: z.string(),
  htmlUrl: z.string().nullable().default(null),
});
export type GithubCommit = z.infer<typeof GithubCommitSchema>;

export const GithubPullSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  state: z.enum(['open', 'closed']),
  draft: z.boolean().default(false),
  merged: z.boolean().default(false),
  author: z.string().nullable().default(null),
  authorAvatarUrl: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
  mergedAt: z.string().nullable().default(null),
  closedAt: z.string().nullable().default(null),
  htmlUrl: z.string(),
  head: z.string(),
  base: z.string(),
  comments: z.number().int().default(0),
  labels: z.array(z.string()).default([]),
  body: z.string().nullable().default(null),
});
export type GithubPull = z.infer<typeof GithubPullSchema>;

export const GithubIssueSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  state: z.enum(['open', 'closed']),
  author: z.string().nullable().default(null),
  authorAvatarUrl: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
  closedAt: z.string().nullable().default(null),
  htmlUrl: z.string(),
  labels: z.array(z.string()).default([]),
  comments: z.number().int().default(0),
  body: z.string().nullable().default(null),
});
export type GithubIssue = z.infer<typeof GithubIssueSchema>;

export const GithubContributorSchema = z.object({
  login: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  htmlUrl: z.string().nullable(),
  contributions: z.number().int(),
  type: z.string().nullable().default(null),
});
export type GithubContributor = z.infer<typeof GithubContributorSchema>;

/* ========================================================================== */
/*                           Health & integration status                      */
/* ========================================================================== */

export const IntegrationStatusSchema = z.object({
  github: GithubIntegrationStatusSchema,
  groq: AiStatusSchema,
  engine: z.object({
    url: z.string(),
    reachable: z.boolean(),
    version: z.string().nullable().default(null),
    latencyMs: z.number().int().nullable().default(null),
    error: z.string().nullable().default(null),
    health: EngineHealthSchema.nullable().default(null),
  }),
  docker: z.object({ available: z.boolean(), detail: z.string().nullable().default(null) }),
  secretStore: z.object({ backend: z.string(), description: z.string(), secure: z.boolean() }),
});
export type IntegrationStatus = z.infer<typeof IntegrationStatusSchema>;

export const HealthResponseSchema = z.object({
  status: z.enum(['ok', 'degraded']),
  service: z.literal('osmium-api'),
  version: z.string(),
  time: z.string(),
  uptimeSeconds: z.number().nonnegative(),
  dataDir: z.string(),
  database: z.object({
    ok: z.boolean(),
    collections: z.array(z.object({ name: z.string(), integrity: z.string(), records: z.number().int().nullable() })),
    recoveryIncidents: z.number().int().nonnegative(),
    journalPending: z.boolean(),
  }),
  engine: z.object({
    status: z.enum(['ok', 'unavailable']),
    url: z.string(),
    version: z.string().nullable(),
    latencyMs: z.number().int().nullable(),
    error: z.string().nullable(),
  }),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/* ========================================================================== */
/*                                 Dashboard                                  */
/* ========================================================================== */

export const DataAvailabilitySchema = z.enum(['live', 'stale', 'unavailable', 'error']);
export type DataAvailability = z.infer<typeof DataAvailabilitySchema>;

export interface DashboardResponse {
  generatedAt: string;
  workspace: {
    projects: number;
    activeProjects: number;
    archivedProjects: number;
    repositories: number;
    githubRepositories: number;
    localRepositories: number;
    mappedRepositories: number;
    devices: number;
    requirements: number;
    testCases: number;
    testPlans: number;
    testSuites: number;
    testRuns: number;
    openDefects: number;
    criticalDefects: number;
    environments: number;
    conversations: number;
    jobs: number;
  };
  github: {
    availability: DataAvailability;
    reason: string | null;
    connected: boolean;
    login: string | null;
    fetchedAt: string | null;
    openPullRequests: number | null;
    openIssues: number | null;
    pullRequests: Array<{
      repositoryId: string;
      repositoryName: string;
      number: number;
      title: string;
      author: string | null;
      updatedAt: string;
      htmlUrl: string;
      draft: boolean;
    }>;
    recentCommits: Array<{
      repositoryId: string;
      repositoryName: string;
      source: 'github' | 'local';
      sha: string;
      shortSha: string;
      message: string;
      author: string;
      date: string;
      htmlUrl: string | null;
    }>;
    errors: Array<{ repository: string; message: string }>;
  };
  qa: {
    availability: DataAvailability;
    reason: string | null;
    latestRun: { id: string; code: string; name: string; projectId: string; status: string; completedAt: string | null; summary: { total: number; executed: number; passed: number; failed: number; blocked: number; skipped: number; notRun: number; passRate: number | null } } | null;
    totals: { runs: number; executed: number; passed: number; failed: number; blocked: number; passRate: number | null };
    openDefects: number;
    criticalDefects: number;
    defectsBySeverity: Record<string, number>;
    defectTrend: Array<{ date: string; opened: number; closed: number; open: number }>;
    recentRuns: Array<{ id: string; code: string; name: string; status: string; startedAt: string; completedAt: string | null; passRate: number | null; total: number }>;
  };
  environments: {
    availability: DataAvailability;
    reason: string | null;
    total: number;
    up: number;
    down: number;
    degraded: number;
    unknown: number;
    items: Array<{ id: string; name: string; type: string; status: string; responseTimeMs: number | null; lastCheckedAt: string | null; stale: boolean; baseUrl: string }>;
    lastCheckedAt: string | null;
  };
  builds: {
    availability: 'unavailable';
    reason: string;
    items: Array<{ id: string; name: string; status: string; at: string }>;
  };
  sync: {
    availability: DataAvailability;
    reason: string | null;
    mappedRepositories: number;
    dirtyRepositories: number;
    aheadRepositories: number;
    behindRepositories: number;
    conflictedRepositories: number;
    lastSyncAt: string | null;
    items: Array<{ repositoryId: string; name: string; branch: string | null; dirty: boolean; ahead: number; behind: number; conflicted: number; lastScannedAt: string | null }>;
  };
  activity: Activity[];
  notifications: { unread: number; recent: Notification[] };
  aiSummary: {
    availability: DataAvailability;
    reason: string | null;
    latest: { conversationId: string; title: string; content: string; createdAt: string } | null;
  };
  engine: {
    availability: DataAvailability;
    reason: string | null;
    url: string;
    reachable: boolean;
    version: string | null;
    capabilities: Record<string, { available: boolean; version: string | null }> | null;
  };
  limitations: string[];
}

/* ========================================================================== */
/*                                   Analytics                                */
/* ========================================================================== */

export interface AnalyticsOverview {
  generatedAt: string;
  rangeDays: number;
  projectId: string | null;
  qaTrend: Array<{ date: string; runs: number; executed: number; passed: number; failed: number; blocked: number; passRate: number | null }>;
  defectTrend: Array<{ date: string; opened: number; closed: number; open: number }>;
  defectBySeverity: Array<{ severity: string; count: number }>;
  defectByStatus: Array<{ status: string; count: number }>;
  runTrend: Array<{ runId: string; code: string; name: string; projectId: string; completedAt: string | null; total: number; passed: number; failed: number; passRate: number | null }>;
  automation: {
    total: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    timedOut: number;
    successRate: number | null;
    avgDurationMs: number | null;
    byKind: Array<{ kind: string; total: number; succeeded: number; failed: number }>;
  };
  monitoring: Array<{ environmentId: string; name: string; type: string; status: string; uptimePercent: number | null; avgResponseTimeMs: number | null; checks: number }>;
  activity: Array<{ date: string; count: number }>;
  projects: Array<{ projectId: string; name: string; testCases: number; openDefects: number; runs: number; passRate: number | null; lastActivityAt: string | null }>;
}
