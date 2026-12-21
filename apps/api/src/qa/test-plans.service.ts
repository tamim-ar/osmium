import { Injectable } from '@nestjs/common';
import {
  TestPlanCreateInputSchema,
  TestPlanUpdateInputSchema,
  type TestCase,
  type TestPlan,
  type TestPlanCreateInput,
  type TestPlanUpdateInput,
  type TestPlanWithRelations,
  type TestRun,
  type TestSuite,
  type TestSuiteKind,
} from '@nexora/types';
import { AppError, newId, nowIso } from '@nexora/shared';
import { DatabaseService, CountersService } from '../database/database.module';
import { ActivityService } from '../activity/activity.module';
import { ProjectsService } from '../projects/projects.service';
import { parseOrThrow, requireConfirm } from '../common/zod';
import { byNewest } from '../common/helpers';

export interface TestPlanListOptions {
  projectId?: string;
  status?: string;
  search?: string;
}

/** Unique, order-preserving list of case ids a plan covers (explicit cases + cases from its suites). */
export function effectivePlanCaseIds(plan: Pick<TestPlan, 'testCaseIds' | 'suiteIds'>, suites: TestSuite[]): string[] {
  const ids = new Set<string>(plan.testCaseIds);
  for (const suite of suites) {
    if (plan.suiteIds.includes(suite.id)) for (const caseId of suite.testCaseIds) ids.add(caseId);
  }
  return [...ids];
}

/** Remove ids that do not exist and duplicates. */
export function uniqueExisting(ids: string[], existing: Set<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!existing.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

@Injectable()
export class TestPlansService {
  constructor(
    private readonly database: DatabaseService,
    private readonly counters: CountersService,
    private readonly projects: ProjectsService,
    private readonly activity: ActivityService,
  ) {}

  private async validateRefs(projectId: string, testCaseIds?: string[], suiteIds?: string[]): Promise<void> {
    const [cases, suites] = await Promise.all([
      this.database.collection<TestCase>('test-cases').list(),
      this.database.collection<TestSuite>('test-suites').list(),
    ]);
    if (testCaseIds && testCaseIds.length > 0) {
      const byId = new Map(cases.map((item) => [item.id, item]));
      const missing = testCaseIds.filter((id) => !byId.has(id));
      if (missing.length > 0) throw AppError.validation(`Unknown test case id(s): ${missing.join(', ')}.`, { missing });
      const foreign = testCaseIds.filter((id) => byId.get(id)?.projectId !== projectId);
      if (foreign.length > 0) throw AppError.validation('Test cases in a plan must belong to the plan\'s project.', { foreign });
    }
    if (suiteIds && suiteIds.length > 0) {
      const byId = new Map(suites.map((item) => [item.id, item]));
      const missing = suiteIds.filter((id) => !byId.has(id));
      if (missing.length > 0) throw AppError.validation(`Unknown test suite id(s): ${missing.join(', ')}.`, { missing });
      const foreign = suiteIds.filter((id) => byId.get(id)?.projectId !== projectId);
      if (foreign.length > 0) throw AppError.validation('Test suites in a plan must belong to the plan\'s project.', { foreign });
    }
  }

  private async loadRelated(): Promise<{ cases: TestCase[]; suites: TestSuite[] }> {
    const [cases, suites] = await Promise.all([
      this.database.collection<TestCase>('test-cases').list(),
      this.database.collection<TestSuite>('test-suites').list(),
    ]);
    return { cases, suites };
  }

  private enrich(plan: TestPlan, cases: TestCase[], suites: TestSuite[]): TestPlanWithRelations {
    const caseIds = effectivePlanCaseIds(plan, suites);
    const caseById = new Map(cases.map((item) => [item.id, item]));
    const planSuites = suites.filter((suite) => plan.suiteIds.includes(suite.id));
    return {
      ...plan,
      testCases: caseIds.map((id) => caseById.get(id)).filter((item): item is TestCase => Boolean(item)),
      suites: planSuites.map((suite) => ({
        id: suite.id,
        code: suite.code,
        name: suite.name,
        kind: suite.kind as TestSuiteKind,
        caseCount: suite.testCaseIds.length,
      })),
    };
  }

  async list(options: TestPlanListOptions = {}): Promise<TestPlanWithRelations[]> {
    let plans = await this.database.collection<TestPlan>('test-plans').list();
    if (options.projectId) plans = plans.filter((plan) => plan.projectId === options.projectId);
    if (options.status) plans = plans.filter((plan) => plan.status === options.status);
    const needle = options.search?.trim().toLowerCase();
    if (needle) plans = plans.filter((plan) => `${plan.code} ${plan.name} ${plan.releaseVersion} ${plan.description}`.toLowerCase().includes(needle));
    const { cases, suites } = await this.loadRelated();
    return plans.sort(byNewest((plan) => plan.updatedAt)).map((plan) => this.enrich(plan, cases, suites));
  }

  async require(id: string): Promise<TestPlan> {
    const plan = await this.database.collection<TestPlan>('test-plans').get(id);
    if (!plan) throw AppError.notFound('Test plan', id);
    return plan;
  }

  async get(id: string): Promise<TestPlanWithRelations> {
    const plan = await this.require(id);
    const { cases, suites } = await this.loadRelated();
    return this.enrich(plan, cases, suites);
  }

  async create(input: TestPlanCreateInput): Promise<TestPlanWithRelations> {
    const parsed = parseOrThrow(TestPlanCreateInputSchema, input, 'Invalid test plan');
    await this.projects.requireProject(parsed.projectId);
    await this.validateRefs(parsed.projectId, parsed.testCaseIds, parsed.suiteIds);
    const now = nowIso();
    const plan = await this.database.transaction(['test-plans', 'counters'], (tx) => {
      const code = this.counters.next(tx, 'TP');
      const record: TestPlan = {
        id: newId('tpl'),
        code,
        projectId: parsed.projectId,
        name: parsed.name,
        description: parsed.description ?? '',
        releaseVersion: parsed.releaseVersion ?? '',
        objectives: parsed.objectives ?? [],
        status: parsed.status ?? 'draft',
        testCaseIds: [...new Set(parsed.testCaseIds ?? [])],
        suiteIds: [...new Set(parsed.suiteIds ?? [])],
        owner: parsed.owner ?? 'local-user',
        startDate: parsed.startDate ?? null,
        targetDate: parsed.targetDate ?? null,
        createdAt: now,
        updatedAt: now,
      };
      tx.collection<TestPlan>('test-plans').insert(record);
      return record;
    });
    await this.activity.record({
      type: 'test-plan.created',
      entityType: 'test-plan',
      entityId: plan.id,
      projectId: plan.projectId,
      summary: `Created test plan ${plan.code}: ${plan.name}`,
    });
    return this.get(plan.id);
  }

  async update(id: string, input: TestPlanUpdateInput): Promise<TestPlanWithRelations> {
    const patch = parseOrThrow(TestPlanUpdateInputSchema, input, 'Invalid test plan update');
    const existing = await this.require(id);
    await this.validateRefs(existing.projectId, patch.testCaseIds, patch.suiteIds);
    const updated: TestPlan = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.releaseVersion !== undefined ? { releaseVersion: patch.releaseVersion } : {}),
      ...(patch.objectives !== undefined ? { objectives: patch.objectives } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.testCaseIds !== undefined ? { testCaseIds: [...new Set(patch.testCaseIds)] } : {}),
      ...(patch.suiteIds !== undefined ? { suiteIds: [...new Set(patch.suiteIds)] } : {}),
      ...(patch.owner !== undefined ? { owner: patch.owner } : {}),
      ...(patch.startDate !== undefined ? { startDate: patch.startDate } : {}),
      ...(patch.targetDate !== undefined ? { targetDate: patch.targetDate } : {}),
      updatedAt: nowIso(),
    };
    await this.database.collection<TestPlan>('test-plans').update(id, updated);
    await this.activity.record({
      type: 'test-plan.updated',
      entityType: 'test-plan',
      entityId: id,
      projectId: updated.projectId,
      summary: `Updated test plan ${updated.code}`,
      metadata: { fields: Object.keys(patch) },
    });
    return this.get(id);
  }

  async remove(id: string, confirm: unknown): Promise<{ deleted: boolean; id: string; detachedRuns: number }> {
    const existing = await this.require(id);
    requireConfirm(confirm, 'Deleting a test plan keeps its historical test runs (they become unlinked). Pass confirm=true to proceed.');
    let detachedRuns = 0;
    await this.database.transaction(['test-plans', 'test-runs'], (tx) => {
      const runs = tx.collection<TestRun>('test-runs');
      for (const run of runs.getAll()) {
        if (run.planId === id) {
          run.planId = null;
          run.updatedAt = nowIso();
          detachedRuns += 1;
        }
      }
      tx.collection<TestPlan>('test-plans').remove(id);
    });
    await this.activity.record({
      type: 'test-plan.deleted',
      entityType: 'test-plan',
      entityId: id,
      projectId: existing.projectId,
      summary: `Deleted test plan ${existing.code}`,
      metadata: { detachedRuns },
    });
    return { deleted: true, id, detachedRuns };
  }
}
