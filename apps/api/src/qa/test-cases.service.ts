import { Injectable } from '@nestjs/common';
import {
  TestCaseCreateInputSchema,
  TestCaseUpdateInputSchema,
  type Requirement,
  type TestCase,
  type TestCaseCreateInput,
  type TestCaseListQuery,
  type TestCaseUpdateInput,
  type TestPlan,
  type TestSuite,
} from '@osmium/types';
import { AppError, newId, nowIso } from '@osmium/shared';
import { DatabaseService, CountersService } from '../database/database.module';
import { ActivityService } from '../activity/activity.module';
import { ProjectsService } from '../projects/projects.service';
import { parseOrThrow, requireConfirm } from '../common/zod';
import { byNewest } from '../common/helpers';

@Injectable()
export class TestCasesService {
  constructor(
    private readonly database: DatabaseService,
    private readonly counters: CountersService,
    private readonly projects: ProjectsService,
    private readonly activity: ActivityService,
  ) {}

  /** Validate that every requirement id exists and belongs to the same project. */
  async assertRequirementIds(requirementIds: string[] | undefined, projectId: string): Promise<void> {
    if (!requirementIds || requirementIds.length === 0) return;
    const requirements = await this.database.collection<Requirement>('requirements').list();
    const byId = new Map(requirements.map((req) => [req.id, req]));
    const missing = requirementIds.filter((id) => !byId.has(id));
    if (missing.length > 0) throw AppError.validation(`Unknown requirement id(s): ${missing.join(', ')}.`, { missing });
    const foreign = requirementIds.filter((id) => byId.get(id)?.projectId !== projectId);
    if (foreign.length > 0) throw AppError.validation('Linked requirements must belong to the same project as the test case.', { foreign });
  }

  async list(query: TestCaseListQuery = {}): Promise<TestCase[]> {
    let items = await this.database.collection<TestCase>('test-cases').list();
    if (query.projectId) items = items.filter((item) => item.projectId === query.projectId);
    if (query.suiteId) {
      const suite = await this.database.collection<TestSuite>('test-suites').get(query.suiteId);
      const ids = new Set(suite?.testCaseIds ?? []);
      items = items.filter((item) => ids.has(item.id));
    }
    if (query.planId) {
      const plan = await this.database.collection<TestPlan>('test-plans').get(query.planId);
      const suites = plan ? await this.database.collection<TestSuite>('test-suites').list() : [];
      const ids = new Set<string>(plan?.testCaseIds ?? []);
      for (const suite of suites) if (plan?.suiteIds.includes(suite.id)) for (const caseId of suite.testCaseIds) ids.add(caseId);
      items = items.filter((item) => ids.has(item.id));
    }
    if (query.priority) items = items.filter((item) => item.priority === query.priority);
    if (query.severity) items = items.filter((item) => item.severity === query.severity);
    if (query.type) items = items.filter((item) => item.type === query.type);
    if (query.automationStatus) items = items.filter((item) => item.automationStatus === query.automationStatus);
    if (query.requirementId) items = items.filter((item) => item.requirementIds.includes(query.requirementId as string));
    if (query.module) items = items.filter((item) => item.module.toLowerCase() === (query.module as string).toLowerCase());
    if (query.tag) items = items.filter((item) => item.tags.includes(query.tag as string));
    const needle = query.search?.trim().toLowerCase();
    if (needle) {
      items = items.filter((item) => `${item.code} ${item.title} ${item.description} ${item.module} ${item.tags.join(' ')}`.toLowerCase().includes(needle));
    }
    return items.sort(byNewest((item) => item.updatedAt));
  }

  async require(id: string): Promise<TestCase> {
    const item = await this.database.collection<TestCase>('test-cases').get(id);
    if (!item) throw AppError.notFound('Test case', id);
    return item;
  }

  get(id: string): Promise<TestCase> {
    return this.require(id);
  }

  async create(input: TestCaseCreateInput): Promise<TestCase> {
    const parsed = parseOrThrow(TestCaseCreateInputSchema, input, 'Invalid test case');
    await this.projects.requireProject(parsed.projectId);
    await this.assertRequirementIds(parsed.requirementIds, parsed.projectId);
    const now = nowIso();
    const testCase = await this.database.transaction(['test-cases', 'counters'], (tx) => {
      const code = this.counters.next(tx, 'TC');
      const record: TestCase = {
        id: newId('tc'),
        code,
        projectId: parsed.projectId,
        title: parsed.title,
        description: parsed.description ?? '',
        preconditions: parsed.preconditions ?? [],
        steps: parsed.steps ?? [],
        expectedResult: parsed.expectedResult ?? '',
        priority: parsed.priority ?? 'medium',
        severity: parsed.severity ?? 'major',
        type: parsed.type ?? 'functional',
        module: parsed.module ?? '',
        tags: parsed.tags ?? [],
        requirementIds: [...new Set(parsed.requirementIds ?? [])],
        automationStatus: parsed.automationStatus ?? 'manual',
        automationRef: parsed.automationRef ?? null,
        attachments: parsed.attachments ?? [],
        createdBy: parsed.createdBy ?? 'local-user',
        createdAt: now,
        updatedAt: now,
      };
      tx.collection<TestCase>('test-cases').insert(record);
      return record;
    });
    await this.activity.record({
      type: 'test-case.created',
      entityType: 'test-case',
      entityId: testCase.id,
      projectId: testCase.projectId,
      summary: `Created test case ${testCase.code}: ${testCase.title}`,
    });
    return testCase;
  }

  async update(id: string, input: TestCaseUpdateInput): Promise<TestCase> {
    const patch = parseOrThrow(TestCaseUpdateInputSchema, input, 'Invalid test case update');
    const existing = await this.require(id);
    if (patch.requirementIds !== undefined) await this.assertRequirementIds(patch.requirementIds, existing.projectId);
    const updated: TestCase = {
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.preconditions !== undefined ? { preconditions: patch.preconditions } : {}),
      ...(patch.steps !== undefined ? { steps: patch.steps } : {}),
      ...(patch.expectedResult !== undefined ? { expectedResult: patch.expectedResult } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      ...(patch.severity !== undefined ? { severity: patch.severity } : {}),
      ...(patch.type !== undefined ? { type: patch.type } : {}),
      ...(patch.module !== undefined ? { module: patch.module } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
      ...(patch.requirementIds !== undefined ? { requirementIds: [...new Set(patch.requirementIds)] } : {}),
      ...(patch.automationStatus !== undefined ? { automationStatus: patch.automationStatus } : {}),
      ...(patch.automationRef !== undefined ? { automationRef: patch.automationRef } : {}),
      ...(patch.attachments !== undefined ? { attachments: patch.attachments } : {}),
      updatedAt: nowIso(),
    };
    const saved = await this.database.collection<TestCase>('test-cases').update(id, updated);
    await this.activity.record({
      type: 'test-case.updated',
      entityType: 'test-case',
      entityId: id,
      projectId: saved.projectId,
      summary: `Updated test case ${saved.code}`,
      metadata: { fields: Object.keys(patch) },
    });
    return saved;
  }

  async remove(id: string, confirm: unknown): Promise<{ deleted: boolean; id: string; removedFromPlans: number; removedFromSuites: number }> {
    const existing = await this.require(id);
    requireConfirm(confirm, 'Deleting a test case removes it from plans, suites and future runs (historical run results are kept). Pass confirm=true to proceed.');
    let removedFromPlans = 0;
    let removedFromSuites = 0;
    await this.database.transaction(['test-cases', 'test-plans', 'test-suites'], (tx) => {
      const plans = tx.collection<TestPlan>('test-plans');
      for (const plan of plans.getAll()) {
        if (plan.testCaseIds.includes(id)) {
          plan.testCaseIds = plan.testCaseIds.filter((caseId) => caseId !== id);
          plan.updatedAt = nowIso();
          removedFromPlans += 1;
        }
      }
      const suites = tx.collection<TestSuite>('test-suites');
      for (const suite of suites.getAll()) {
        if (suite.testCaseIds.includes(id)) {
          suite.testCaseIds = suite.testCaseIds.filter((caseId) => caseId !== id);
          suite.updatedAt = nowIso();
          removedFromSuites += 1;
        }
      }
      tx.collection<TestCase>('test-cases').remove(id);
    });
    await this.activity.record({
      type: 'test-case.deleted',
      entityType: 'test-case',
      entityId: id,
      projectId: existing.projectId,
      summary: `Deleted test case ${existing.code}`,
      metadata: { removedFromPlans, removedFromSuites },
    });
    return { deleted: true, id, removedFromPlans, removedFromSuites };
  }
}
