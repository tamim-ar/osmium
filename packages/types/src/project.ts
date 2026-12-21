import { z } from 'zod';
import { IdSchema, IsoTimestampSchema, TagsSchema } from './common';

export const ProjectCategorySchema = z.enum([
  'web',
  'backend',
  'api',
  'mobile',
  'desktop',
  'automation',
  'devops',
  'library',
  'experimental',
  'custom',
]);
export type ProjectCategory = z.infer<typeof ProjectCategorySchema>;

export const PROJECT_CATEGORY_LABELS: Record<ProjectCategory, string> = {
  web: 'Web application',
  backend: 'Backend application',
  api: 'API',
  mobile: 'Mobile application',
  desktop: 'Desktop application',
  automation: 'Automation project',
  devops: 'DevOps project',
  library: 'Library / package',
  experimental: 'Experimental',
  custom: 'Custom',
};

export const ProjectStatusSchema = z.enum(['planning', 'active', 'maintenance', 'paused', 'archived']);
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

export const PROJECT_STATUS_LABELS: Record<ProjectStatus, string> = {
  planning: 'Planning',
  active: 'Active',
  maintenance: 'Maintenance',
  paused: 'Paused',
  archived: 'Archived',
};

export const ProjectSchema = z.object({
  id: IdSchema,
  name: z.string().trim().min(1).max(120),
  /** Short uppercase key (e.g. NEX). Optional, unique when present. */
  key: z
    .string()
    .trim()
    .regex(/^[A-Z][A-Z0-9]{1,9}$/, 'Key must be 2–10 uppercase letters/digits starting with a letter')
    .nullable()
    .default(null),
  description: z.string().max(5000).default(''),
  category: ProjectCategorySchema,
  customCategory: z.string().trim().max(60).nullable().default(null),
  status: ProjectStatusSchema.default('active'),
  tags: TagsSchema.default([]),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, 'Color must be a hex value like #6366f1')
    .nullable()
    .default(null),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  archivedAt: IsoTimestampSchema.nullable().default(null),
});
export type Project = z.infer<typeof ProjectSchema>;

const projectInputBase = z.object({
  name: z.string().trim().min(1).max(120),
  key: z
    .string()
    .trim()
    .regex(/^[A-Z][A-Z0-9]{1,9}$/, 'Key must be 2–10 uppercase letters/digits starting with a letter')
    .nullable()
    .optional(),
  description: z.string().max(5000).optional(),
  category: ProjectCategorySchema.optional(),
  customCategory: z.string().trim().max(60).nullable().optional(),
  status: ProjectStatusSchema.optional(),
  tags: TagsSchema.optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, 'Color must be a hex value like #6366f1')
    .nullable()
    .optional(),
});

export const ProjectCreateInputSchema = projectInputBase.extend({
  name: z.string().trim().min(1).max(120),
  category: ProjectCategorySchema.default('web'),
});
export type ProjectCreateInput = z.infer<typeof ProjectCreateInputSchema>;

export const ProjectUpdateInputSchema = projectInputBase.partial();
export type ProjectUpdateInput = z.infer<typeof ProjectUpdateInputSchema>;

export const ProjectListQuerySchema = z.object({
  status: ProjectStatusSchema.optional(),
  category: ProjectCategorySchema.optional(),
  tag: z.string().optional(),
  search: z.string().optional(),
  includeArchived: z.enum(['true', 'false']).optional(),
});
export type ProjectListQuery = z.infer<typeof ProjectListQuerySchema>;

/** Project enriched with related entities, used by list/detail responses. */
export interface ProjectWithRelations extends Project {
  repositories: Array<{
    id: string;
    name: string;
    origin: 'github' | 'local';
    fullName: string | null;
    defaultBranch: string | null;
    mapped: boolean;
    private: boolean | null;
    language: string | null;
  }>;
  stats: {
    repositories: number;
    requirements: number;
    testCases: number;
    testPlans: number;
    testSuites: number;
    testRuns: number;
    openDefects: number;
    criticalDefects: number;
    openDefectsBySeverity: Record<string, number>;
    environments: number;
    environmentsDown: number;
    latestPassRate: number | null;
    lastActivityAt: string | null;
  };
}

export const ProjectDeleteImpactSchema = z.object({
  projectId: IdSchema,
  counts: z.object({
    repositories: z.number().int(),
    requirements: z.number().int(),
    testPlans: z.number().int(),
    testSuites: z.number().int(),
    testCases: z.number().int(),
    testRuns: z.number().int(),
    defects: z.number().int(),
    environments: z.number().int(),
  }),
});
export type ProjectDeleteImpact = z.infer<typeof ProjectDeleteImpactSchema>;
