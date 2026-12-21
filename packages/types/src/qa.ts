import { z } from 'zod';
import {
  AttachmentRefSchema,
  IdSchema,
  IsoTimestampSchema,
  PrioritySchema,
  SeveritySchema,
  TagsSchema,
} from './common';

/* ------------------------------- Requirements ------------------------------- */

export const RequirementStatusSchema = z.enum(['draft', 'approved', 'in_progress', 'implemented', 'verified', 'deferred', 'rejected']);
export type RequirementStatus = z.infer<typeof RequirementStatusSchema>;

export const RequirementSchema = z.object({
  id: IdSchema,
  projectId: IdSchema,
  code: z.string().min(1).max(24),
  title: z.string().trim().min(1).max(240),
  description: z.string().max(10000).default(''),
  priority: PrioritySchema.default('medium'),
  status: RequirementStatusSchema.default('draft'),
  acceptanceCriteria: z.array(z.string().max(2000)).max(50).default([]),
  source: z.string().max(200).nullable().default(null),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type Requirement = z.infer<typeof RequirementSchema>;

export const RequirementCreateInputSchema = z.object({
  projectId: IdSchema,
  title: z.string().trim().min(1).max(240),
  description: z.string().max(10000).optional(),
  priority: PrioritySchema.optional(),
  status: RequirementStatusSchema.optional(),
  acceptanceCriteria: z.array(z.string().max(2000)).max(50).optional(),
  source: z.string().max(200).nullable().optional(),
});
export type RequirementCreateInput = z.infer<typeof RequirementCreateInputSchema>;

export const RequirementUpdateInputSchema = z.object({
  title: z.string().trim().min(1).max(240).optional(),
  description: z.string().max(10000).optional(),
  priority: PrioritySchema.optional(),
  status: RequirementStatusSchema.optional(),
  acceptanceCriteria: z.array(z.string().max(2000)).max(50).optional(),
  source: z.string().max(200).nullable().optional(),
});
export type RequirementUpdateInput = z.infer<typeof RequirementUpdateInputSchema>;

/* --------------------------------- Test cases -------------------------------- */

export const TestPrioritySchema = PrioritySchema;
export const TestSeveritySchema = SeveritySchema;
export const TestTypeSchema = z.enum([
  'functional',
  'regression',
  'smoke',
  'api',
  'ui',
  'integration',
  'performance',
  'security',
  'mobile',
  'exploratory',
  'accessibility',
]);
export type TestType = z.infer<typeof TestTypeSchema>;

export const AutomationStatusSchema = z.enum(['manual', 'automated', 'partial', 'to_automate']);
export type AutomationStatus = z.infer<typeof AutomationStatusSchema>;

export const TestStepSchema = z.object({
  action: z.string().trim().min(1).max(2000),
  expected: z.string().max(2000).default(''),
});
export type TestStep = z.infer<typeof TestStepSchema>;

export const TestCaseSchema = z.object({
  id: IdSchema,
  code: z.string().min(1).max(24),
  projectId: IdSchema,
  title: z.string().trim().min(1).max(240),
  description: z.string().max(10000).default(''),
  preconditions: z.array(z.string().max(2000)).max(50).default([]),
  steps: z.array(TestStepSchema).max(100).default([]),
  expectedResult: z.string().max(5000).default(''),
  priority: TestPrioritySchema.default('medium'),
  severity: TestSeveritySchema.default('major'),
  type: TestTypeSchema.default('functional'),
  module: z.string().trim().max(120).default(''),
  tags: TagsSchema.default([]),
  requirementIds: z.array(IdSchema).max(50).default([]),
  automationStatus: AutomationStatusSchema.default('manual'),
  automationRef: z.string().max(500).nullable().default(null),
  attachments: z.array(AttachmentRefSchema).max(30).default([]),
  createdBy: z.string().max(80).default('local-user'),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type TestCase = z.infer<typeof TestCaseSchema>;

export const TestCaseCreateInputSchema = z.object({
  projectId: IdSchema,
  title: z.string().trim().min(1).max(240),
  description: z.string().max(10000).optional(),
  preconditions: z.array(z.string().max(2000)).max(50).optional(),
  steps: z.array(TestStepSchema).max(100).optional(),
  expectedResult: z.string().max(5000).optional(),
  priority: TestPrioritySchema.optional(),
  severity: TestSeveritySchema.optional(),
  type: TestTypeSchema.optional(),
  module: z.string().trim().max(120).optional(),
  tags: TagsSchema.optional(),
  requirementIds: z.array(IdSchema).max(50).optional(),
  automationStatus: AutomationStatusSchema.optional(),
  automationRef: z.string().max(500).nullable().optional(),
  attachments: z.array(AttachmentRefSchema).max(30).optional(),
  createdBy: z.string().max(80).optional(),
});
export type TestCaseCreateInput = z.infer<typeof TestCaseCreateInputSchema>;

export const TestCaseUpdateInputSchema = TestCaseCreateInputSchema.omit({ projectId: true }).partial();
export type TestCaseUpdateInput = z.infer<typeof TestCaseUpdateInputSchema>;

export const TestCaseListQuerySchema = z.object({
  projectId: z.string().optional(),
  suiteId: z.string().optional(),
  planId: z.string().optional(),
  priority: TestPrioritySchema.optional(),
  severity: TestSeveritySchema.optional(),
  type: TestTypeSchema.optional(),
  automationStatus: AutomationStatusSchema.optional(),
  requirementId: z.string().optional(),
  module: z.string().optional(),
  tag: z.string().optional(),
  search: z.string().optional(),
});
export type TestCaseListQuery = z.infer<typeof TestCaseListQuerySchema>;

/* --------------------------------- Test plans -------------------------------- */

export const TestPlanStatusSchema = z.enum(['draft', 'active', 'completed', 'archived']);
export type TestPlanStatus = z.infer<typeof TestPlanStatusSchema>;

export const TestPlanSchema = z.object({
  id: IdSchema,
  code: z.string().min(1).max(24),
  projectId: IdSchema,
  name: z.string().trim().min(1).max(200),
  description: z.string().max(5000).default(''),
  releaseVersion: z.string().trim().max(60).default(''),
  objectives: z.array(z.string().max(1000)).max(30).default([]),
  status: TestPlanStatusSchema.default('draft'),
  testCaseIds: z.array(IdSchema).max(2000).default([]),
  suiteIds: z.array(IdSchema).max(200).default([]),
  owner: z.string().max(80).default('local-user'),
  startDate: z.string().max(40).nullable().default(null),
  targetDate: z.string().max(40).nullable().default(null),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type TestPlan = z.infer<typeof TestPlanSchema>;

export const TestPlanCreateInputSchema = z.object({
  projectId: IdSchema,
  name: z.string().trim().min(1).max(200),
  description: z.string().max(5000).optional(),
  releaseVersion: z.string().trim().max(60).optional(),
  objectives: z.array(z.string().max(1000)).max(30).optional(),
  status: TestPlanStatusSchema.optional(),
  testCaseIds: z.array(IdSchema).max(2000).optional(),
  suiteIds: z.array(IdSchema).max(200).optional(),
  owner: z.string().max(80).optional(),
  startDate: z.string().max(40).nullable().optional(),
  targetDate: z.string().max(40).nullable().optional(),
});
export type TestPlanCreateInput = z.infer<typeof TestPlanCreateInputSchema>;

export const TestPlanUpdateInputSchema = TestPlanCreateInputSchema.omit({ projectId: true }).partial();
export type TestPlanUpdateInput = z.infer<typeof TestPlanUpdateInputSchema>;

/* --------------------------------- Test suites ------------------------------- */

export const TestSuiteKindSchema = z.enum(['functional', 'regression', 'smoke', 'sanity', 'integration', 'automation', 'custom']);
export type TestSuiteKind = z.infer<typeof TestSuiteKindSchema>;

export const SuiteRevisionSchema = z.object({
  id: IdSchema,
  at: IsoTimestampSchema,
  actor: z.string().max(80),
  action: z.enum(['created', 'updated', 'cases_added', 'cases_removed']),
  summary: z.string().max(500),
  testCaseIds: z.array(IdSchema),
});
export type SuiteRevision = z.infer<typeof SuiteRevisionSchema>;

export const MAX_SUITE_REVISIONS = 50;

export const TestSuiteSchema = z.object({
  id: IdSchema,
  code: z.string().min(1).max(24),
  projectId: IdSchema,
  name: z.string().trim().min(1).max(200),
  description: z.string().max(5000).default(''),
  kind: TestSuiteKindSchema.default('functional'),
  testCaseIds: z.array(IdSchema).max(2000).default([]),
  revisions: z.array(SuiteRevisionSchema).max(100).default([]),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type TestSuite = z.infer<typeof TestSuiteSchema>;

export const TestSuiteCreateInputSchema = z.object({
  projectId: IdSchema,
  name: z.string().trim().min(1).max(200),
  description: z.string().max(5000).optional(),
  kind: TestSuiteKindSchema.optional(),
  testCaseIds: z.array(IdSchema).max(2000).optional(),
});
export type TestSuiteCreateInput = z.infer<typeof TestSuiteCreateInputSchema>;

export const TestSuiteUpdateInputSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(5000).optional(),
  kind: TestSuiteKindSchema.optional(),
  actor: z.string().max(80).optional(),
});
export type TestSuiteUpdateInput = z.infer<typeof TestSuiteUpdateInputSchema>;

export const TestSuiteCasesInputSchema = z.object({
  add: z.array(IdSchema).max(500).optional(),
  remove: z.array(IdSchema).max(500).optional(),
  actor: z.string().max(80).optional(),
});
export type TestSuiteCasesInput = z.infer<typeof TestSuiteCasesInputSchema>;

/* --------------------------- Composite view contracts ------------------------ */

export interface TestPlanWithRelations extends TestPlan {
  testCases: TestCase[];
  suites: Array<{ id: string; code: string; name: string; kind: TestSuiteKind; caseCount: number }>;
}

export interface TestSuiteWithCases extends TestSuite {
  cases: Array<{ id: string; code: string; title: string; priority: string; type: string; automationStatus: string; deleted: boolean }>;
}

/* ------------------------------ Test runs / results -------------------------- */

export const TestResultStatusSchema = z.enum(['not_run', 'passed', 'failed', 'blocked', 'skipped']);
export type TestResultStatus = z.infer<typeof TestResultStatusSchema>;

export const TestRunStatusSchema = z.enum(['in_progress', 'completed', 'aborted']);
export type TestRunStatus = z.infer<typeof TestRunStatusSchema>;

export const TestResultSchema = z.object({
  testCaseId: IdSchema,
  status: TestResultStatusSchema.default('not_run'),
  actualResult: z.string().max(5000).default(''),
  comment: z.string().max(5000).default(''),
  tester: z.string().max(80).nullable().default(null),
  executedAt: IsoTimestampSchema.nullable().default(null),
  environmentId: IdSchema.nullable().default(null),
  evidence: z.array(AttachmentRefSchema).max(30).default([]),
  defectIds: z.array(IdSchema).max(50).default([]),
  updatedAt: IsoTimestampSchema.nullable().default(null),
});
export type TestResult = z.infer<typeof TestResultSchema>;

export const TestRunSchema = z.object({
  id: IdSchema,
  code: z.string().min(1).max(24),
  projectId: IdSchema,
  planId: IdSchema.nullable().default(null),
  suiteId: IdSchema.nullable().default(null),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(5000).default(''),
  tester: z.string().max(80).default('local-user'),
  environmentId: IdSchema.nullable().default(null),
  status: TestRunStatusSchema.default('in_progress'),
  startedAt: IsoTimestampSchema,
  completedAt: IsoTimestampSchema.nullable().default(null),
  results: z.array(TestResultSchema).max(5000).default([]),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type TestRun = z.infer<typeof TestRunSchema>;

export const TestRunCreateInputSchema = z.object({
  projectId: IdSchema,
  name: z.string().trim().min(1).max(200),
  description: z.string().max(5000).optional(),
  planId: IdSchema.nullable().optional(),
  suiteId: IdSchema.nullable().optional(),
  environmentId: IdSchema.nullable().optional(),
  tester: z.string().max(80).optional(),
  /** Explicit test case selection. When omitted, cases are taken from the plan or suite. */
  testCaseIds: z.array(IdSchema).min(1).max(1000).optional(),
});
export type TestRunCreateInput = z.infer<typeof TestRunCreateInputSchema>;

export const TestResultUpdateInputSchema = z.object({
  status: TestResultStatusSchema,
  actualResult: z.string().max(5000).optional(),
  comment: z.string().max(5000).optional(),
  tester: z.string().max(80).optional(),
  environmentId: IdSchema.nullable().optional(),
  evidence: z.array(AttachmentRefSchema).max(30).optional(),
  defectIds: z.array(IdSchema).max(50).optional(),
});
export type TestResultUpdateInput = z.infer<typeof TestResultUpdateInputSchema>;

export const RunSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  executed: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  notRun: z.number().int().nonnegative(),
  /** passed / (passed + failed). Null when nothing has passed or failed yet. */
  passRate: z.number().min(0).max(100).nullable(),
  /** executed / total, 0–100. */
  executionRate: z.number().min(0).max(100),
  durationMs: z.number().int().nonnegative().nullable(),
});
export type RunSummary = z.infer<typeof RunSummarySchema>;

export interface TestRunWithSummary extends TestRun {
  summary: RunSummary;
  /** Enriched test case metadata for display. */
  tests: Array<{
    testCaseId: string;
    code: string;
    title: string;
    type: string;
    priority: string;
    severity: string;
    module: string;
    automationStatus: string;
    deleted: boolean;
  }>;
}

export const TestRunListQuerySchema = z.object({
  projectId: z.string().optional(),
  planId: z.string().optional(),
  status: TestRunStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type TestRunListQuery = z.infer<typeof TestRunListQuerySchema>;

export const TestRunUpdateInputSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(5000).optional(),
  tester: z.string().max(80).optional(),
  environmentId: IdSchema.nullable().optional(),
});
export type TestRunUpdateInput = z.infer<typeof TestRunUpdateInputSchema>;

export const TestRunCompleteInputSchema = z.object({
  /** Complete even when some tests are still not run. */
  force: z.boolean().optional(),
});
export type TestRunCompleteInput = z.infer<typeof TestRunCompleteInputSchema>;

/* --------------------------- Traceability & reports -------------------------- */

export const CoverageStatusSchema = z.enum(['covered', 'not_covered', 'failing', 'not_run']);
export type CoverageStatus = z.infer<typeof CoverageStatusSchema>;

export interface TraceabilityRequirementRow {
  requirement: Requirement;
  testCases: Array<{ id: string; code: string; title: string; automationStatus: string }>;
  latestResults: Record<string, TestResultStatus | 'not_run'>;
  defectIds: string[];
  defectCodes: string[];
  covered: boolean;
  coverageStatus: CoverageStatus;
}

export interface TraceabilityMatrix {
  projectId: string | null;
  generatedAt: string;
  requirements: TraceabilityRequirementRow[];
  uncoveredTestCases: Array<{ id: string; code: string; title: string; projectId: string }>;
  orphanDefects: Array<{ id: string; code: string; title: string; status: string }>;
  summary: {
    totalRequirements: number;
    coveredRequirements: number;
    coveragePercent: number;
    failingRequirements: number;
    notRunRequirements: number;
    totalTestCases: number;
    linkedTestCases: number;
    totalDefects: number;
  };
}

export interface DefectTrendPoint {
  date: string;
  opened: number;
  closed: number;
  open: number;
}

export interface QaReport {
  generatedAt: string;
  projectId: string | null;
  planId: string | null;
  planName: string | null;
  releaseVersion: string | null;
  latestRun: { id: string; code: string; name: string; status: TestRunStatus; startedAt: string; completedAt: string | null } | null;
  execution: RunSummary & { runCount: number };
  passRate: number | null;
  blocked: { count: number; tests: Array<{ testCaseId: string; code: string; title: string }> };
  failedTests: Array<{ testCaseId: string; code: string; title: string; severity: string; priority: string; defectIds: string[] }>;
  regression: { total: number; executed: number; passed: number; failed: number; passRate: number | null };
  defects: {
    total: number;
    open: number;
    closed: number;
    criticalOpen: number;
    byStatus: Record<string, number>;
    bySeverity: Record<string, number>;
    openedInPeriod: number;
    closedInPeriod: number;
  };
  defectTrend: DefectTrendPoint[];
  requirementCoverage: { total: number; covered: number; percent: number; failing: number; notRun: number };
  releaseQuality: {
    score: number | null;
    grade: 'A' | 'B' | 'C' | 'D' | 'F' | 'N/A';
    factors: Array<{ label: string; value: string; impact: 'positive' | 'negative' | 'neutral' }>;
  };
  history: Array<{
    runId: string;
    code: string;
    name: string;
    completedAt: string | null;
    total: number;
    passed: number;
    failed: number;
    passRate: number | null;
  }>;
  dataAvailability: { hasRuns: boolean; hasDefects: boolean; hasRequirements: boolean };
}
