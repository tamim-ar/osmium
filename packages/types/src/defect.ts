import { z } from 'zod';
import { AttachmentRefSchema, IdSchema, IsoTimestampSchema, SeveritySchema, TagsSchema } from './common';

export const DefectStatusSchema = z.enum(['new', 'open', 'in_progress', 'fixed', 'retest', 'reopened', 'verified', 'closed', 'rejected']);
export type DefectStatus = z.infer<typeof DefectStatusSchema>;

export const DEFECT_STATUS_LABELS: Record<DefectStatus, string> = {
  new: 'New',
  open: 'Open',
  in_progress: 'In Progress',
  fixed: 'Fixed',
  retest: 'Retest',
  reopened: 'Reopened',
  verified: 'Verified',
  closed: 'Closed',
  rejected: 'Rejected',
};

/** Statuses that count as "still open" in dashboards and reports. */
export const OPEN_DEFECT_STATUSES: DefectStatus[] = ['new', 'open', 'in_progress', 'retest', 'reopened'];
export const CLOSED_DEFECT_STATUSES: DefectStatus[] = ['closed', 'rejected'];

/** Allowed workflow transitions. Every change is recorded in the defect history. */
export const DEFECT_TRANSITIONS: Record<DefectStatus, DefectStatus[]> = {
  new: ['open', 'in_progress', 'rejected', 'closed'],
  open: ['in_progress', 'fixed', 'rejected', 'closed'],
  in_progress: ['fixed', 'open', 'rejected'],
  fixed: ['retest', 'reopened', 'verified', 'closed'],
  retest: ['verified', 'reopened', 'fixed'],
  reopened: ['in_progress', 'fixed', 'rejected'],
  verified: ['closed', 'reopened'],
  closed: ['reopened'],
  rejected: ['reopened', 'open'],
};

export const DefectPrioritySchema = z.enum(['urgent', 'high', 'medium', 'low']);
export type DefectPriority = z.infer<typeof DefectPrioritySchema>;

export const DefectCommentSchema = z.object({
  id: IdSchema,
  author: z.string().max(80),
  body: z.string().min(1).max(5000),
  createdAt: IsoTimestampSchema,
});
export type DefectComment = z.infer<typeof DefectCommentSchema>;

export const DefectHistoryEntrySchema = z.object({
  id: IdSchema,
  at: IsoTimestampSchema,
  actor: z.string().max(80),
  action: z.string().max(80),
  field: z.string().max(60).nullable().default(null),
  from: z.string().max(200).nullable().default(null),
  to: z.string().max(200).nullable().default(null),
});
export type DefectHistoryEntry = z.infer<typeof DefectHistoryEntrySchema>;

export const DefectSchema = z.object({
  id: IdSchema,
  code: z.string().min(1).max(24),
  projectId: IdSchema.nullable().default(null),
  title: z.string().trim().min(1).max(240),
  description: z.string().max(10000).default(''),
  severity: SeveritySchema.default('major'),
  priority: DefectPrioritySchema.default('medium'),
  status: DefectStatusSchema.default('new'),
  reproductionSteps: z.array(z.string().max(2000)).max(50).default([]),
  expectedResult: z.string().max(5000).default(''),
  actualResult: z.string().max(5000).default(''),
  environmentId: IdSchema.nullable().default(null),
  environmentText: z.string().max(200).default(''),
  browser: z.string().max(160).default(''),
  deviceInfo: z.string().max(200).default(''),
  attachments: z.array(AttachmentRefSchema).max(50).default([]),
  testCaseId: IdSchema.nullable().default(null),
  testRunId: IdSchema.nullable().default(null),
  requirementId: IdSchema.nullable().default(null),
  commitSha: z.string().max(80).nullable().default(null),
  assignee: z.string().max(80).nullable().default(null),
  reporter: z.string().max(80).default('local-user'),
  labels: TagsSchema.default([]),
  comments: z.array(DefectCommentSchema).max(500).default([]),
  history: z.array(DefectHistoryEntrySchema).max(1000).default([]),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  resolvedAt: IsoTimestampSchema.nullable().default(null),
  closedAt: IsoTimestampSchema.nullable().default(null),
});
export type Defect = z.infer<typeof DefectSchema>;

export const DefectCreateInputSchema = z.object({
  projectId: IdSchema.nullable().optional(),
  title: z.string().trim().min(1).max(240),
  description: z.string().max(10000).optional(),
  severity: SeveritySchema.optional(),
  priority: DefectPrioritySchema.optional(),
  status: DefectStatusSchema.optional(),
  reproductionSteps: z.array(z.string().max(2000)).max(50).optional(),
  expectedResult: z.string().max(5000).optional(),
  actualResult: z.string().max(5000).optional(),
  environmentId: IdSchema.nullable().optional(),
  environmentText: z.string().max(200).optional(),
  browser: z.string().max(160).optional(),
  deviceInfo: z.string().max(200).optional(),
  attachments: z.array(AttachmentRefSchema).max(50).optional(),
  testCaseId: IdSchema.nullable().optional(),
  testRunId: IdSchema.nullable().optional(),
  requirementId: IdSchema.nullable().optional(),
  commitSha: z.string().max(80).nullable().optional(),
  assignee: z.string().max(80).nullable().optional(),
  reporter: z.string().max(80).optional(),
  labels: TagsSchema.optional(),
});
export type DefectCreateInput = z.infer<typeof DefectCreateInputSchema>;

export const DefectUpdateInputSchema = z.object({
  projectId: IdSchema.nullable().optional(),
  title: z.string().trim().min(1).max(240).optional(),
  description: z.string().max(10000).optional(),
  severity: SeveritySchema.optional(),
  priority: DefectPrioritySchema.optional(),
  reproductionSteps: z.array(z.string().max(2000)).max(50).optional(),
  expectedResult: z.string().max(5000).optional(),
  actualResult: z.string().max(5000).optional(),
  environmentId: IdSchema.nullable().optional(),
  environmentText: z.string().max(200).optional(),
  browser: z.string().max(160).optional(),
  deviceInfo: z.string().max(200).optional(),
  attachments: z.array(AttachmentRefSchema).max(50).optional(),
  testCaseId: IdSchema.nullable().optional(),
  testRunId: IdSchema.nullable().optional(),
  requirementId: IdSchema.nullable().optional(),
  commitSha: z.string().max(80).nullable().optional(),
  assignee: z.string().max(80).nullable().optional(),
  labels: TagsSchema.optional(),
  actor: z.string().max(80).optional(),
});
export type DefectUpdateInput = z.infer<typeof DefectUpdateInputSchema>;

export const DefectStatusChangeInputSchema = z.object({
  status: DefectStatusSchema,
  actor: z.string().max(80).optional(),
  note: z.string().max(2000).optional(),
});
export type DefectStatusChangeInput = z.infer<typeof DefectStatusChangeInputSchema>;

export const DefectCommentInputSchema = z.object({
  body: z.string().trim().min(1).max(5000),
  author: z.string().max(80).optional(),
});
export type DefectCommentInput = z.infer<typeof DefectCommentInputSchema>;

export const DefectListQuerySchema = z.object({
  projectId: z.string().optional(),
  status: DefectStatusSchema.optional(),
  severity: SeveritySchema.optional(),
  priority: DefectPrioritySchema.optional(),
  testCaseId: z.string().optional(),
  environmentId: z.string().optional(),
  search: z.string().optional(),
  openOnly: z.enum(['true', 'false']).optional(),
});
export type DefectListQuery = z.infer<typeof DefectListQuerySchema>;

export interface DefectStats {
  total: number;
  open: number;
  closed: number;
  criticalOpen: number;
  byStatus: Record<string, number>;
  bySeverity: Record<string, number>;
  byPriority: Record<string, number>;
  trend: Array<{ date: string; opened: number; closed: number; open: number }>;
}
