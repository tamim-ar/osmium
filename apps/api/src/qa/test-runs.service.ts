import { Injectable } from '@nestjs/common';
import {
  TestResultUpdateInputSchema,
  TestRunCompleteInputSchema,
  TestRunCreateInputSchema,
  TestRunUpdateInputSchema,
  type Defect,
  type RunSummary,
  type TestCase,
  type TestPlan,
  type TestResult,
  type TestResultUpdateInput,
  type TestRun,
  type TestRunCompleteInput,
  type TestRunCreateInput,
  type TestRunListQuery,
  type TestRunUpdateInput,
  type TestRunWithSummary,
  type TestSuite,
} from '@osmium/types';
import { AppError, ErrorCodes, newId, nowIso } from '@osmium/shared';
import { DatabaseService, CountersService } from '../database/database.module';
import { ActivityService, NotificationsService } from '../activity/activity.module';
import { ProjectsService } from '../projects/projects.service';
import { parseOrThrow, requireConfirm } from '../common/zod';
import { byNewest, round } from '../common/helpers';
import { effectivePlanCaseIds } from './test-plans.service';

export function summarizeRun(run: Pick<TestRun, 'results' | 'startedAt' | 'completedAt'>): RunSummary {
  const total = run.results.length;
  let passed = 0;
  let failed = 0;
  let blocked = 0;
  let skipped = 0;
  let notRun = 0;
  for (const result of run.results) {
    switch (result.status) {
      case 'passed':
        passed += 1;
        break;
      case 'failed':
        failed += 1;
        break;
      case 'blocked':
        blocked += 1;
        break;
      case 'skipped':
        skipped += 1;
        break;
      default:
        notRun += 1;
    }
  }
  const executed = total - notRun;
  const decided = passed + failed;
  const passRate = decided > 0 ? round((passed / decided) * 100, 1) : null;
  const executionRate = total > 0 ? round((executed / total) * 100, 1) : 0;
  let durationMs: number | null = null;
  if (run.completedAt) {
    const diff = Date.parse(run.completedAt) - Date.parse(run.startedAt);
    durationMs = Number.isFinite(diff) && diff >= 0 ? diff : null;
  }
  return { total, executed, passed, failed, blocked, skipped, notRun, passRate, executionRate, durationMs };
}

@Injectable()
export class TestRunsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly counters: CountersService,
    private readonly projects: ProjectsService,
    private readonly activity: ActivityService,
    private readonly notifications: NotificationsService,
  ) {}

  private async loadCases(): Promise<Map<string, TestCase>> {
    const cases = await this.database.collection<TestCase>('test-cases').list();
    return new Map(cases.map((item) => [item.id, item]));
  }

  private enrich(run: TestRun, cases: Map<string, TestCase>): TestRunWithSummary {
    return {
      ...run,
      summary: summarizeRun(run),
      tests: run.results.map((result) => {
        const found = cases.get(result.testCaseId);
        return found
          ? {
              testCaseId: result.testCaseId,
              code: found.code,
              title: found.title,
              type: found.type,
              priority: found.priority,
              severity: found.severity,
              module: found.module,
              automationStatus: found.automationStatus,
              deleted: false,
            }
          : {
              testCaseId: result.testCaseId,
              code: '—',
              title: 'Deleted test case',
              type: 'functional',
              priority: 'medium',
              severity: 'major',
              module: '',
              automationStatus: 'manual',
              deleted: true,
            };
      }),
    };
  }

  async list(query: TestRunListQuery = {}): Promise<TestRunWithSummary[]> {
    let runs = await this.database.collection<TestRun>('test-runs').list();
    if (query.projectId) runs = runs.filter((run) => run.projectId === query.projectId);
    if (query.planId) runs = runs.filter((run) => run.planId === query.planId);
    if (query.status) runs = runs.filter((run) => run.status === query.status);
    runs = runs.sort(byNewest((run) => run.startedAt)).slice(0, query.limit ?? 100);
    const cases = await this.loadCases();
    return runs.map((run) => this.enrich(run, cases));
  }

  async require(id: string): Promise<TestRun> {
    const run = await this.database.collection<TestRun>('test-runs').get(id);
    if (!run) throw AppError.notFound('Test run', id);
    return run;
  }

  async get(id: string): Promise<TestRunWithSummary> {
    const run = await this.require(id);
    return this.enrich(run, await this.loadCases());
  }

  async create(input: TestRunCreateInput): Promise<TestRunWithSummary> {
    const parsed = parseOrThrow(TestRunCreateInputSchema, input, 'Invalid test run');
    await this.projects.requireProject(parsed.projectId);
    const cases = await this.database.collection<TestCase>('test-cases').list();
    const caseById = new Map(cases.map((item) => [item.id, item]));

    let plan: TestPlan | null = null;
    let suite: TestSuite | null = null;
    if (parsed.planId) {
      plan = await this.database.collection<TestPlan>('test-plans').get(parsed.planId) ?? null;
      if (!plan) throw AppError.notFound('Test plan', parsed.planId);
      if (plan.projectId !== parsed.projectId) throw AppError.validation('The selected test plan belongs to a different project.');
    }
    if (parsed.suiteId) {
      suite = await this.database.collection<TestSuite>('test-suites').get(parsed.suiteId) ?? null;
      if (!suite) throw AppError.notFound('Test suite', parsed.suiteId);
      if (suite.projectId !== parsed.projectId) throw AppError.validation('The selected test suite belongs to a different project.');
    }
    if (parsed.environmentId) {
      const env = await this.database.collection<{ id: string }>('environments').get(parsed.environmentId);
      if (!env) throw AppError.notFound('Environment', parsed.environmentId);
    }

    let selected: string[];
    if (parsed.testCaseIds && parsed.testCaseIds.length > 0) {
      selected = [...new Set(parsed.testCaseIds)];
    } else if (plan) {
      const suites = await this.database.collection<TestSuite>('test-suites').list();
      selected = effectivePlanCaseIds(plan, suites);
    } else if (suite) {
      selected = [...suite.testCaseIds];
    } else {
      selected = [];
    }
    if (selected.length === 0) {
      throw AppError.validation('The test run needs at least one test case. Select cases explicitly or choose a plan/suite that contains cases.');
    }
    const missing = selected.filter((caseId) => !caseById.has(caseId));
    if (missing.length > 0) throw AppError.validation(`Unknown test case id(s): ${missing.join(', ')}.`, { missing });
    const foreign = selected.filter((caseId) => caseById.get(caseId)?.projectId !== parsed.projectId);
    if (foreign.length > 0) throw AppError.validation('All test cases in a run must belong to the run\'s project.', { foreign });

    const now = nowIso();
    const run = await this.database.transaction(['test-runs', 'counters'], (tx) => {
      const code = this.counters.next(tx, 'TR');
      const results: TestResult[] = selected.map((testCaseId) => ({
        testCaseId,
        status: 'not_run',
        actualResult: '',
        comment: '',
        tester: null,
        executedAt: null,
        environmentId: parsed.environmentId ?? null,
        evidence: [],
        defectIds: [],
        updatedAt: null,
      }));
      const record: TestRun = {
        id: newId('trn'),
        code,
        projectId: parsed.projectId,
        planId: parsed.planId ?? null,
        suiteId: parsed.suiteId ?? null,
        name: parsed.name,
        description: parsed.description ?? '',
        tester: parsed.tester ?? 'local-user',
        environmentId: parsed.environmentId ?? null,
        status: 'in_progress',
        startedAt: now,
        completedAt: null,
        results,
        createdAt: now,
        updatedAt: now,
      };
      tx.collection<TestRun>('test-runs').insert(record);
      return record;
    });
    await this.activity.record({
      type: 'test-run.started',
      entityType: 'test-run',
      entityId: run.id,
      projectId: run.projectId,
      summary: `Started test run ${run.code}: ${run.name} (${run.results.length} tests)`,
    });
    return this.enrich(run, caseById);
  }

  async update(id: string, input: TestRunUpdateInput): Promise<TestRunWithSummary> {
    const patch = parseOrThrow(TestRunUpdateInputSchema, input, 'Invalid test run update');
    const existing = await this.require(id);
    if (patch.environmentId) {
      const env = await this.database.collection<{ id: string }>('environments').get(patch.environmentId);
      if (!env) throw AppError.notFound('Environment', patch.environmentId);
    }
    const updated: TestRun = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.tester !== undefined ? { tester: patch.tester } : {}),
      ...(patch.environmentId !== undefined ? { environmentId: patch.environmentId } : {}),
      updatedAt: nowIso(),
    };
    await this.database.collection<TestRun>('test-runs').update(id, updated);
    return this.enrich(updated, await this.loadCases());
  }

  async setResult(runId: string, testCaseId: string, input: TestResultUpdateInput): Promise<TestRunWithSummary> {
    const patch = parseOrThrow(TestResultUpdateInputSchema, input, 'Invalid test result');
    if (patch.defectIds && patch.defectIds.length > 0) {
      const defects = await this.database.collection<Defect>('defects').list();
      const known = new Set(defects.map((defect) => defect.id));
      const missing = patch.defectIds.filter((defectId) => !known.has(defectId));
      if (missing.length > 0) throw AppError.validation(`Unknown defect id(s): ${missing.join(', ')}.`, { missing });
    }
    const cases = await this.loadCases();
    const updated = await this.database.transaction(['test-runs'], (tx) => {
      const col = tx.collection<TestRun>('test-runs');
      const run = col.get(runId);
      if (!run) throw AppError.notFound('Test run', runId);
      if (run.status !== 'in_progress') {
        throw new AppError(`Test run ${run.code} is ${run.status}; results can only be recorded while it is in progress.`, { code: ErrorCodes.CONFLICT, status: 409 });
      }
      const result = run.results.find((item) => item.testCaseId === testCaseId);
      if (!result) throw AppError.notFound('Test case in run', testCaseId);
      const now = nowIso();
      result.status = patch.status;
      if (patch.actualResult !== undefined) result.actualResult = patch.actualResult;
      if (patch.comment !== undefined) result.comment = patch.comment;
      if (patch.tester !== undefined) result.tester = patch.tester;
      if (patch.environmentId !== undefined) result.environmentId = patch.environmentId;
      else if (result.environmentId === null && run.environmentId) result.environmentId = run.environmentId;
      if (patch.evidence !== undefined) result.evidence = patch.evidence;
      if (patch.defectIds !== undefined) result.defectIds = [...new Set(patch.defectIds)];
      result.executedAt = patch.status === 'not_run' ? null : now;
      result.updatedAt = now;
      run.updatedAt = now;
      return { ...run, results: run.results.map((item) => ({ ...item })) };
    });
    return this.enrich(updated, cases);
  }

  async complete(runId: string, input: TestRunCompleteInput = {}): Promise<TestRunWithSummary> {
    const parsed = parseOrThrow(TestRunCompleteInputSchema, input ?? {}, 'Invalid completion request');
    const cases = await this.loadCases();
    const updated = await this.database.transaction(['test-runs'], (tx) => {
      const col = tx.collection<TestRun>('test-runs');
      const run = col.get(runId);
      if (!run) throw AppError.notFound('Test run', runId);
      if (run.status !== 'in_progress') throw AppError.conflict(`Test run ${run.code} is already ${run.status}.`, ErrorCodes.CONFLICT);
      const notRun = run.results.filter((result) => result.status === 'not_run').length;
      if (notRun > 0 && parsed.force !== true) {
        throw new AppError(`${notRun} test(s) have not been executed. Run them or complete the run with force=true to mark them as not run.`, {
          code: ErrorCodes.CONFIRMATION_REQUIRED,
          status: 409,
          details: { notRun },
        });
      }
      const now = nowIso();
      run.status = 'completed';
      run.completedAt = now;
      run.updatedAt = now;
      return structuredClone(run);
    });
    const summary = summarizeRun(updated);
    const runWithSummary = this.enrich(updated, cases);
    await this.activity.record({
      type: 'test-run.completed',
      entityType: 'test-run',
      entityId: runId,
      projectId: updated.projectId,
      summary: `Completed test run ${updated.code}: ${summary.passed} passed, ${summary.failed} failed, ${summary.blocked} blocked, ${summary.notRun} not run (${summary.passRate ?? '–'}% pass rate)`,
    });
    const failed = summary.failed > 0;
    await this.notifications.create({
      type: 'qa',
      severity: failed ? 'warning' : 'success',
      title: `Test run ${updated.code} completed`,
      message: `${summary.passed}/${summary.total} passed, ${summary.failed} failed, ${summary.blocked} blocked. Pass rate: ${summary.passRate ?? '–'}%.`,
      link: `/qa/runs/detail?id=${updated.id}`,
      metadata: { runId: updated.id, projectId: updated.projectId },
    });
    return runWithSummary;
  }

  async abort(runId: string, confirm: unknown): Promise<TestRunWithSummary> {
    const run = await this.require(runId);
    requireConfirm(confirm, 'Aborting a test run stops execution and marks it as aborted. Pass confirm=true to proceed.');
    if (run.status !== 'in_progress') throw AppError.conflict(`Test run ${run.code} is already ${run.status}.`, ErrorCodes.CONFLICT);
    const now = nowIso();
    const updated = await this.database.collection<TestRun>('test-runs').update(runId, { status: 'aborted', completedAt: now, updatedAt: now });
    await this.activity.record({
      type: 'test-run.aborted',
      entityType: 'test-run',
      entityId: runId,
      projectId: run.projectId,
      summary: `Aborted test run ${run.code}`,
    });
    return this.enrich(updated, await this.loadCases());
  }

  async remove(runId: string, confirm: unknown): Promise<{ deleted: boolean; id: string }> {
    const run = await this.require(runId);
    requireConfirm(confirm, `Deleting test run ${run.code} and its results is permanent. Pass confirm=true to proceed.`);
    await this.database.collection<TestRun>('test-runs').remove(runId);
    await this.activity.record({
      type: 'test-run.deleted',
      entityType: 'test-run',
      entityId: runId,
      projectId: run.projectId,
      summary: `Deleted test run ${run.code}`,
    });
    return { deleted: true, id: runId };
  }
}
