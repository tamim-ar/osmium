import { Injectable } from '@nestjs/common';
import {
  MAX_SUITE_REVISIONS,
  TestSuiteCasesInputSchema,
  TestSuiteCreateInputSchema,
  TestSuiteUpdateInputSchema,
  type SuiteRevision,
  type TestCase,
  type TestPlan,
  type TestRun,
  type TestSuite,
  type TestSuiteCasesInput,
  type TestSuiteCreateInput,
  type TestSuiteUpdateInput,
  type TestSuiteWithCases,
} from '@osmium/types';
import { AppError, newId, nowIso } from '@osmium/shared';
import { DatabaseService, CountersService } from '../database/database.module';
import { ActivityService } from '../activity/activity.module';
import { ProjectsService } from '../projects/projects.service';
import { parseOrThrow, requireConfirm } from '../common/zod';
import { byNewest } from '../common/helpers';

export interface TestSuiteListOptions {
  projectId?: string;
  search?: string;
}

@Injectable()
export class TestSuitesService {
  constructor(
    private readonly database: DatabaseService,
    private readonly counters: CountersService,
    private readonly projects: ProjectsService,
    private readonly activity: ActivityService,
  ) {}

  private async validateCaseIds(projectId: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const cases = await this.database.collection<TestCase>('test-cases').list();
    const byId = new Map(cases.map((item) => [item.id, item]));
    const missing = ids.filter((id) => !byId.has(id));
    if (missing.length > 0) throw AppError.validation(`Unknown test case id(s): ${missing.join(', ')}.`, { missing });
    const foreign = ids.filter((id) => byId.get(id)?.projectId !== projectId);
    if (foreign.length > 0) throw AppError.validation('Test cases in a suite must belong to the suite\'s project.', { foreign });
  }

  private enrich(suite: TestSuite, cases: TestCase[]): TestSuiteWithCases {
    const byId = new Map(cases.map((item) => [item.id, item]));
    return {
      ...suite,
      cases: suite.testCaseIds.map((id) => {
        const found = byId.get(id);
        return found
          ? { id: found.id, code: found.code, title: found.title, priority: found.priority, type: found.type, automationStatus: found.automationStatus, deleted: false }
          : { id, code: '—', title: 'Deleted test case', priority: 'medium', type: 'functional', automationStatus: 'manual', deleted: true };
      }),
    };
  }

  async list(options: TestSuiteListOptions = {}): Promise<TestSuiteWithCases[]> {
    let suites = await this.database.collection<TestSuite>('test-suites').list();
    if (options.projectId) suites = suites.filter((suite) => suite.projectId === options.projectId);
    const needle = options.search?.trim().toLowerCase();
    if (needle) suites = suites.filter((suite) => `${suite.code} ${suite.name} ${suite.description} ${suite.kind}`.toLowerCase().includes(needle));
    const cases = await this.database.collection<TestCase>('test-cases').list();
    return suites.sort(byNewest((suite) => suite.updatedAt)).map((suite) => this.enrich(suite, cases));
  }

  async require(id: string): Promise<TestSuite> {
    const suite = await this.database.collection<TestSuite>('test-suites').get(id);
    if (!suite) throw AppError.notFound('Test suite', id);
    return suite;
  }

  async get(id: string): Promise<TestSuiteWithCases> {
    const suite = await this.require(id);
    const cases = await this.database.collection<TestCase>('test-cases').list();
    return this.enrich(suite, cases);
  }

  private makeRevision(action: SuiteRevision['action'], summary: string, testCaseIds: string[], actor: string): SuiteRevision {
    return { id: newId('rev'), at: nowIso(), actor: actor.slice(0, 80), action, summary: summary.slice(0, 500), testCaseIds: [...testCaseIds] };
  }

  private capRevisions(revisions: SuiteRevision[]): SuiteRevision[] {
    if (revisions.length <= MAX_SUITE_REVISIONS) return revisions;
    return revisions.slice(revisions.length - MAX_SUITE_REVISIONS);
  }

  async create(input: TestSuiteCreateInput): Promise<TestSuiteWithCases> {
    const parsed = parseOrThrow(TestSuiteCreateInputSchema, input, 'Invalid test suite');
    await this.projects.requireProject(parsed.projectId);
    const testCaseIds = [...new Set(parsed.testCaseIds ?? [])];
    await this.validateCaseIds(parsed.projectId, testCaseIds);
    const now = nowIso();
    const suite = await this.database.transaction(['test-suites', 'counters'], (tx) => {
      const code = this.counters.next(tx, 'TS');
      const record: TestSuite = {
        id: newId('tsu'),
        code,
        projectId: parsed.projectId,
        name: parsed.name,
        description: parsed.description ?? '',
        kind: parsed.kind ?? 'functional',
        testCaseIds,
        revisions: [this.makeRevision('created', `Created suite with ${testCaseIds.length} test case(s)`, testCaseIds, 'local-user')],
        createdAt: now,
        updatedAt: now,
      };
      tx.collection<TestSuite>('test-suites').insert(record);
      return record;
    });
    await this.activity.record({
      type: 'test-suite.created',
      entityType: 'test-suite',
      entityId: suite.id,
      projectId: suite.projectId,
      summary: `Created test suite ${suite.code}: ${suite.name}`,
    });
    return this.get(suite.id);
  }

  async update(id: string, input: TestSuiteUpdateInput): Promise<TestSuiteWithCases> {
    const patch = parseOrThrow(TestSuiteUpdateInputSchema, input, 'Invalid test suite update');
    const existing = await this.require(id);
    const changed: string[] = [];
    if (patch.name !== undefined && patch.name !== existing.name) changed.push(`renamed to '${patch.name}'`);
    if (patch.description !== undefined && patch.description !== existing.description) changed.push('description');
    if (patch.kind !== undefined && patch.kind !== existing.kind) changed.push(`kind → ${patch.kind}`);
    if (changed.length === 0) return this.get(id);
    const now = nowIso();
    const updated: TestSuite = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
      revisions: this.capRevisions([...existing.revisions, this.makeRevision('updated', `Updated ${changed.join(', ')}`, existing.testCaseIds, patch.actor ?? 'local-user')]),
      updatedAt: now,
    };
    await this.database.collection<TestSuite>('test-suites').update(id, updated);
    await this.activity.record({
      type: 'test-suite.updated',
      entityType: 'test-suite',
      entityId: id,
      projectId: updated.projectId,
      summary: `Updated test suite ${updated.code}`,
    });
    return this.get(id);
  }

  async updateCases(id: string, input: TestSuiteCasesInput): Promise<TestSuiteWithCases> {
    const parsed = parseOrThrow(TestSuiteCasesInputSchema, input, 'Invalid suite cases update');
    const existing = await this.require(id);
    const add = [...new Set(parsed.add ?? [])];
    const remove = new Set(parsed.remove ?? []);
    await this.validateCaseIds(existing.projectId, add.filter((caseId) => !existing.testCaseIds.includes(caseId)));
    const before = new Set(existing.testCaseIds);
    const next: string[] = existing.testCaseIds.filter((caseId) => !remove.has(caseId));
    const added: string[] = [];
    for (const caseId of add) {
      if (!before.has(caseId) && !next.includes(caseId)) {
        next.push(caseId);
        added.push(caseId);
      }
    }
    const actuallyRemoved = existing.testCaseIds.filter((caseId) => !next.includes(caseId));
    if (added.length === 0 && actuallyRemoved.length === 0) return this.get(id);
    const action: SuiteRevision['action'] = added.length > 0 && actuallyRemoved.length > 0 ? 'updated' : added.length > 0 ? 'cases_added' : 'cases_removed';
    const parts: string[] = [];
    if (added.length > 0) parts.push(`added ${added.length} case(s)`);
    if (actuallyRemoved.length > 0) parts.push(`removed ${actuallyRemoved.length} case(s)`);
    const updated: TestSuite = {
      ...existing,
      testCaseIds: next,
      revisions: this.capRevisions([...existing.revisions, this.makeRevision(action, parts.join(', '), next, parsed.actor ?? 'local-user')]),
      updatedAt: nowIso(),
    };
    await this.database.collection<TestSuite>('test-suites').update(id, updated);
    await this.activity.record({
      type: 'test-suite.cases_updated',
      entityType: 'test-suite',
      entityId: id,
      projectId: updated.projectId,
      summary: `Test suite ${updated.code}: ${parts.join(', ')}`,
    });
    return this.get(id);
  }

  async remove(id: string, confirm: unknown): Promise<{ deleted: boolean; id: string; detachedPlans: number; detachedRuns: number }> {
    const existing = await this.require(id);
    requireConfirm(confirm, 'Deleting a test suite removes it from plans and keeps historical runs unlinked. Pass confirm=true to proceed.');
    let detachedPlans = 0;
    let detachedRuns = 0;
    await this.database.transaction(['test-suites', 'test-plans', 'test-runs'], (tx) => {
      const plans = tx.collection<TestPlan>('test-plans');
      for (const plan of plans.getAll()) {
        if (plan.suiteIds.includes(id)) {
          plan.suiteIds = plan.suiteIds.filter((suiteId) => suiteId !== id);
          plan.updatedAt = nowIso();
          detachedPlans += 1;
        }
      }
      const runs = tx.collection<TestRun>('test-runs');
      for (const run of runs.getAll()) {
        if (run.suiteId === id) {
          run.suiteId = null;
          run.updatedAt = nowIso();
          detachedRuns += 1;
        }
      }
      tx.collection<TestSuite>('test-suites').remove(id);
    });
    await this.activity.record({
      type: 'test-suite.deleted',
      entityType: 'test-suite',
      entityId: id,
      projectId: existing.projectId,
      summary: `Deleted test suite ${existing.code}`,
      metadata: { detachedPlans, detachedRuns },
    });
    return { deleted: true, id, detachedPlans, detachedRuns };
  }
}
