import { z } from 'zod';
import { HttpUrlSchema, IdSchema, IsoTimestampSchema, TagsSchema } from './common';

/* ---------------------------------- GitHub ---------------------------------- */

export const GithubRepoSchema = z.object({
  githubId: z.number().int(),
  owner: z.string().min(1),
  name: z.string().min(1),
  fullName: z.string().min(1),
  private: z.boolean(),
  defaultBranch: z.string().min(1),
  htmlUrl: HttpUrlSchema,
  description: z.string().nullable().default(null),
  language: z.string().nullable().default(null),
  stars: z.number().int().nonnegative().default(0),
  forks: z.number().int().nonnegative().default(0),
  openIssues: z.number().int().nonnegative().default(0),
  watchers: z.number().int().nonnegative().default(0),
  pushedAt: IsoTimestampSchema.nullable().default(null),
  updatedAt: IsoTimestampSchema.nullable().default(null),
  createdAt: IsoTimestampSchema.nullable().default(null),
  archived: z.boolean().default(false),
  topics: z.array(z.string()).default([]),
  license: z.string().nullable().default(null),
  homepage: z.string().nullable().default(null),
  permissions: z
    .object({ admin: z.boolean().optional(), push: z.boolean().optional(), pull: z.boolean().optional() })
    .default({}),
  fetchedAt: IsoTimestampSchema,
});
export type GithubRepo = z.infer<typeof GithubRepoSchema>;

/* ------------------------------- Local mapping ------------------------------ */

export const LocalCommitSchema = z.object({
  sha: z.string().min(1),
  message: z.string(),
  author: z.string(),
  date: IsoTimestampSchema,
});
export type LocalCommit = z.infer<typeof LocalCommitSchema>;

export const LocalMappingSchema = z.object({
  path: z.string().min(1),
  deviceId: IdSchema.nullable().default(null),
  remoteUrl: z.string().nullable().default(null),
  branch: z.string().nullable().default(null),
  headSha: z.string().nullable().default(null),
  upstream: z.string().nullable().default(null),
  ahead: z.number().int().nonnegative().default(0),
  behind: z.number().int().nonnegative().default(0),
  dirty: z.boolean().default(false),
  staged: z.number().int().nonnegative().default(0),
  modified: z.number().int().nonnegative().default(0),
  untracked: z.number().int().nonnegative().default(0),
  conflicted: z.number().int().nonnegative().default(0),
  lastScannedAt: IsoTimestampSchema.nullable().default(null),
  lastSyncAt: IsoTimestampSchema.nullable().default(null),
  lastCommit: LocalCommitSchema.nullable().default(null),
});
export type LocalMapping = z.infer<typeof LocalMappingSchema>;

/* -------------------------------- Repository -------------------------------- */

export const RepositoryOriginSchema = z.enum(['github', 'local']);
export type RepositoryOrigin = z.infer<typeof RepositoryOriginSchema>;

export const RepositorySchema = z.object({
  id: IdSchema,
  projectId: IdSchema.nullable().default(null),
  name: z.string().trim().min(1).max(140),
  description: z.string().max(2000).default(''),
  origin: RepositoryOriginSchema,
  github: GithubRepoSchema.nullable().default(null),
  local: LocalMappingSchema.nullable().default(null),
  tags: TagsSchema.default([]),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type Repository = z.infer<typeof RepositorySchema>;

export const RepositoryCreateInputSchema = z.object({
  name: z.string().trim().min(1).max(140),
  description: z.string().max(2000).optional(),
  projectId: IdSchema.nullable().optional(),
  tags: TagsSchema.optional(),
  /** When provided, the repository is imported from GitHub (requires a connected GitHub account). */
  githubFullName: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Use owner/repository format')
    .optional(),
});
export type RepositoryCreateInput = z.infer<typeof RepositoryCreateInputSchema>;

export const RepositoryUpdateInputSchema = z.object({
  name: z.string().trim().min(1).max(140).optional(),
  description: z.string().max(2000).optional(),
  projectId: IdSchema.nullable().optional(),
  tags: TagsSchema.optional(),
});
export type RepositoryUpdateInput = z.infer<typeof RepositoryUpdateInputSchema>;

export const RepositoryListQuerySchema = z.object({
  projectId: z.string().optional(),
  unassigned: z.enum(['true', 'false']).optional(),
  origin: RepositoryOriginSchema.optional(),
  mapped: z.enum(['true', 'false']).optional(),
  search: z.string().optional(),
});
export type RepositoryListQuery = z.infer<typeof RepositoryListQuerySchema>;

export const LocalMapInputSchema = z.object({
  path: z.string().trim().min(1).max(1024),
  deviceId: IdSchema.nullable().optional(),
});
export type LocalMapInput = z.infer<typeof LocalMapInputSchema>;

/** Repository with computed health flags for list/detail views. */
export interface RepositoryWithHealth extends Repository {
  health: {
    status: 'healthy' | 'attention' | 'dirty' | 'diverged' | 'unmapped' | 'unknown';
    labels: string[];
    localStatus: string;
    remoteStatus: string;
    stale: boolean;
    reasons: string[];
  };
}

/* --------------------------------- Git types -------------------------------- */

export const GitFileStatusSchema = z.enum(['added', 'modified', 'deleted', 'renamed', 'copied', 'untracked', 'conflicted', 'typechange', 'unknown']);
export type GitFileStatus = z.infer<typeof GitFileStatusSchema>;

export const GitFileChangeSchema = z.object({
  path: z.string(),
  oldPath: z.string().nullable().default(null),
  status: GitFileStatusSchema,
  staged: z.boolean(),
  additions: z.number().int().nullable().default(null),
  deletions: z.number().int().nullable().default(null),
});
export type GitFileChange = z.infer<typeof GitFileChangeSchema>;

export const GitOperationSchema = z.enum(['merge', 'rebase', 'cherry-pick', 'bisect', 'revert']);
export type GitOperation = z.infer<typeof GitOperationSchema>;

export const GitStatusSchema = z.object({
  path: z.string().nullable(),
  branch: z.string().nullable(),
  detached: z.boolean(),
  upstream: z.string().nullable(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  staged: z.array(GitFileChangeSchema),
  modified: z.array(GitFileChangeSchema),
  untracked: z.array(z.string()),
  conflicted: z.array(z.string()),
  clean: z.boolean(),
  dirty: z.boolean(),
  operationInProgress: GitOperationSchema.nullable(),
  headSha: z.string().nullable(),
  lastCommit: LocalCommitSchema.nullable(),
  scannedAt: IsoTimestampSchema,
});
export type GitStatus = z.infer<typeof GitStatusSchema>;

export const GitBranchSchema = z.object({
  name: z.string(),
  current: z.boolean(),
  remote: z.boolean(),
  upstream: z.string().nullable().default(null),
  sha: z.string(),
  subject: z.string().nullable().default(null),
  date: z.string().nullable().default(null),
  ahead: z.number().int().nullable().default(null),
  behind: z.number().int().nullable().default(null),
});
export type GitBranch = z.infer<typeof GitBranchSchema>;

export const GitCommitSchema = z.object({
  sha: z.string(),
  shortSha: z.string(),
  message: z.string(),
  subject: z.string(),
  author: z.string(),
  authorEmail: z.string().nullable().default(null),
  date: IsoTimestampSchema,
  parents: z.array(z.string()).default([]),
  refs: z.array(z.string()).default([]),
});
export type GitCommit = z.infer<typeof GitCommitSchema>;

export const GitRemoteSchema = z.object({ name: z.string(), url: z.string() });
export type GitRemote = z.infer<typeof GitRemoteSchema>;

export const CreateBranchInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  checkout: z.boolean().optional(),
  startPoint: z.string().trim().min(1).max(200).optional(),
});
export type CreateBranchInput = z.infer<typeof CreateBranchInputSchema>;

export const CheckoutInputSchema = z.object({
  branch: z.string().trim().min(1).max(200),
  /** Required when switching branches would overwrite local uncommitted changes. */
  confirm: z.boolean().optional(),
});
export type CheckoutInput = z.infer<typeof CheckoutInputSchema>;

export const CommitInputSchema = z.object({
  message: z.string().trim().min(1).max(5000),
  /** Specific paths to stage; omit to stage all tracked/untracked changes. */
  files: z.array(z.string().min(1).max(1024)).max(500).optional(),
});
export type CommitInput = z.infer<typeof CommitInputSchema>;

export const GitDiffQuerySchema = z.object({
  file: z.string().min(1).max(1024).optional(),
  staged: z.enum(['true', 'false']).optional(),
});
export type GitDiffQuery = z.infer<typeof GitDiffQuerySchema>;

export const GitDiffSchema = z.object({
  file: z.string().nullable(),
  staged: z.boolean(),
  patch: z.string(),
  truncated: z.boolean(),
});
export type GitDiff = z.infer<typeof GitDiffSchema>;

/* -------------------------------- Sync types -------------------------------- */

export const SyncRiskLevelSchema = z.enum(['none', 'info', 'confirmation', 'blocked']);
export type SyncRiskLevel = z.infer<typeof SyncRiskLevelSchema>;

export const SyncActionSchema = z.enum(['fetch', 'pull', 'push', 'sync']);
export type SyncAction = z.infer<typeof SyncActionSchema>;

export const RemoteCompareSchema = z.object({
  remoteRef: z.string(),
  remoteSha: z.string().nullable(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  fetchRecommended: z.boolean(),
  incomingCommits: z.array(LocalCommitSchema).default([]),
  outgoingCommits: z.array(LocalCommitSchema).default([]),
});
export type RemoteCompare = z.infer<typeof RemoteCompareSchema>;

export const SyncPlanSchema = z.object({
  action: SyncActionSchema,
  allowed: z.boolean(),
  requiresConfirmation: z.boolean(),
  riskLevel: SyncRiskLevelSchema,
  reasons: z.array(z.string()),
  affectedFiles: z.array(z.string()),
  conflicts: z.array(z.string()),
  summary: z.string(),
  steps: z.array(z.string()),
  blockedReasonCode: z.string().nullable().default(null),
});
export type SyncPlan = z.infer<typeof SyncPlanSchema>;

export const SyncAssessmentSchema = z.object({
  repositoryId: IdSchema,
  repositoryName: z.string(),
  localPath: z.string(),
  branch: z.string().nullable(),
  upstream: z.string().nullable(),
  status: GitStatusSchema,
  remote: RemoteCompareSchema.nullable(),
  plans: z.object({
    fetch: SyncPlanSchema,
    pull: SyncPlanSchema,
    push: SyncPlanSchema,
    sync: SyncPlanSchema,
  }),
  mapped: z.boolean(),
  remoteUrl: z.string().nullable(),
  assessment: z.string(),
  generatedAt: IsoTimestampSchema,
});
export type SyncAssessment = z.infer<typeof SyncAssessmentSchema>;

export const SyncExecuteInputSchema = z.object({
  /** Explicit confirmation for actions whose plan requires it. */
  confirm: z.boolean().optional(),
  /** Acknowledge the exact file list shown to the user. */
  acknowledgedFiles: z.array(z.string()).optional(),
});
export type SyncExecuteInput = z.infer<typeof SyncExecuteInputSchema>;

export const PullAllInputSchema = z.object({
  /** Explicit confirmation to execute fast-forward pulls across all mapped repositories. */
  confirm: z.boolean().optional(),
  /** Check the connected GitHub account for newly created repositories not yet imported. */
  syncGithubImports: z.boolean().optional(),
  /** Find existing local clones or clone missing GitHub repositories before pulling updates. */
  cloneMissing: z.boolean().optional(),
});
export type PullAllInput = z.infer<typeof PullAllInputSchema>;

export const PullAllItemStatusSchema = z.enum(['pulled', 'up_to_date', 'blocked', 'failed', 'skipped']);
export type PullAllItemStatus = z.infer<typeof PullAllItemStatusSchema>;

export const PullAllItemResultSchema = z.object({
  repositoryId: IdSchema,
  repositoryName: z.string(),
  localPath: z.string().nullable(),
  branch: z.string().nullable(),
  status: PullAllItemStatusSchema,
  summary: z.string(),
  detail: z.string().nullable(),
  behind: z.number().int().nonnegative().default(0),
});
export type PullAllItemResult = z.infer<typeof PullAllItemResultSchema>;

export const PullAllResultSchema = z.object({
  total: z.number().int().nonnegative(),
  mapped: z.number().int().nonnegative(),
  importedNew: z.number().int().nonnegative().default(0),
  clonedMissing: z.number().int().nonnegative().default(0),
  mappedExisting: z.number().int().nonnegative().default(0),
  pulled: z.number().int().nonnegative(),
  upToDate: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  warnings: z.array(z.string()).default([]),
  results: z.array(PullAllItemResultSchema),
  finishedAt: IsoTimestampSchema,
});
export type PullAllResult = z.infer<typeof PullAllResultSchema>;

export const SyncResultSchema = z.object({
  ok: z.boolean(),
  action: SyncActionSchema,
  repositoryId: IdSchema,
  status: z.enum(['success', 'failed', 'blocked', 'confirmation_required']),
  summary: z.string(),
  detail: z.string().nullable(),
  output: z.string().default(''),
  plan: SyncPlanSchema.nullable(),
  statusAfter: GitStatusSchema.nullable(),
  recordId: IdSchema.nullable(),
  syncedAt: IsoTimestampSchema,
});
export type SyncResult = z.infer<typeof SyncResultSchema>;

export const SyncRecordSchema = z.object({
  id: IdSchema,
  repositoryId: IdSchema,
  repositoryName: z.string(),
  deviceId: IdSchema.nullable().default(null),
  action: z.enum(['fetch', 'pull', 'push', 'sync', 'map', 'unmap', 'clone']),
  status: z.enum(['success', 'failed', 'blocked', 'confirmation_required']),
  summary: z.string(),
  detail: z.string().nullable().default(null),
  files: z.array(z.string()).default([]),
  startedAt: IsoTimestampSchema,
  finishedAt: IsoTimestampSchema,
  durationMs: z.number().int().nonnegative(),
  createdAt: IsoTimestampSchema,
});
export type SyncRecord = z.infer<typeof SyncRecordSchema>;

/* -------------------------------- Clone / IDE ------------------------------- */

export const CloneInputSchema = z.object({
  targetDir: z.string().trim().min(1).max(1024).optional(),
  reuseExisting: z.boolean().optional(),
});
export type CloneInput = z.infer<typeof CloneInputSchema>;

export const CloneAllInputSchema = z.object({
  targetDir: z.string().trim().min(1).max(1024).optional(),
  reuseExisting: z.boolean().optional(),
});
export type CloneAllInput = z.infer<typeof CloneAllInputSchema>;

export const CloneItemStatusSchema = z.enum(['cloned', 'mapped_existing', 'already_mapped', 'failed', 'skipped']);
export type CloneItemStatus = z.infer<typeof CloneItemStatusSchema>;

export const CloneItemResultSchema = z.object({
  repositoryId: IdSchema,
  repositoryName: z.string(),
  githubFullName: z.string().nullable(),
  localPath: z.string().nullable(),
  status: CloneItemStatusSchema,
  summary: z.string(),
  detail: z.string().nullable(),
});
export type CloneItemResult = z.infer<typeof CloneItemResultSchema>;

export const CloneAllResultSchema = z.object({
  root: z.string(),
  total: z.number().int().nonnegative(),
  cloned: z.number().int().nonnegative(),
  mappedExisting: z.number().int().nonnegative(),
  alreadyMapped: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  results: z.array(CloneItemResultSchema),
  finishedAt: IsoTimestampSchema,
});
export type CloneAllResult = z.infer<typeof CloneAllResultSchema>;

/* ------------------------------ Discovery types ----------------------------- */

export const DiscoverInputSchema = z.object({
  roots: z.array(z.string().trim().min(1).max(1024)).min(1).max(20),
  maxDepth: z.number().int().min(1).max(6).optional(),
});
export type DiscoverInput = z.infer<typeof DiscoverInputSchema>;

export interface DiscoveredRepository {
  path: string;
  name: string;
  remoteUrl: string | null;
  remoteFullName: string | null;
  branch: string | null;
  dirty: boolean;
  headSha: string | null;
  lastCommit: LocalCommit | null;
  alreadyMappedRepositoryId: string | null;
  matchedGithubRepositoryId: string | null;
}
