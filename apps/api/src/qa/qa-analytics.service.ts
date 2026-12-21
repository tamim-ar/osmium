import { Injectable } from '@nestjs/common';
import {
  CLOSED_DEFECT_STATUSES,
  OPEN_DEFECT_STATUSES,
  type CoverageStatus,
  type Defect,
  type DefectTrendPoint,
  type Project,
  type QaReport,
  type Requirement,
  type RunSummary,
  type TestCase,
  type TestPlan,
  type TestResultStatus,
  type TestRun,
  type TraceabilityMatrix,
  type TraceabilityRequirementRow,
} from '@nexora/types';
import { AppError } from '@nexora/shared';
import { DatabaseService } from '../database/database.module';
import { round } from '../common/helpers';
import { defectTrendPoints } from '../defects/defect-trend';
import { summarizeRun } from './test-runs.service';

export interface QaReportOptions {
  projectId?: string | null;
  planId?: string | null;
  periodDays?: number;
}

@Injectable()
export class QaAnalyticsService {
  constructor(private readonly database: DatabaseService) {}

  /** Build the requirement → test case → latest result → defect traceability matrix. */
  async traceability(projectId?: string | null): Promise<TraceabilityMatrix> {
    const [allRequirements, allCases, allRuns, allDefects] = await Promise.all([
      this.database.collection<Requirement>('requirements').list(),
      this.database.collection<TestCase>('test-cases').list(),
      this.database.collection<TestRun>('test-runs').list(),
      this.database.collection<Defect>('defects').list(),
    ]);
    const requirements = (projectId ? allRequirements.filter((item) => item.projectId === projectId) : allRequirements)
      .slice()
      .sort((a, b) => a.code.localeCompare(b.code));
    const cases = projectId ? allCases.filter((item) => item.projectId === projectId) : allCases;
    const runs = projectId ? allRuns.filter((item) => item.projectId === projectId) : allRuns;
    const defects = projectId ? allDefects.filter((item) => item.projectId === projectId) : allDefects;

    // Latest executed result per test case across all runs.
    const latest = new Map<string, { status: TestResultStatus; executedAt: string; runStartedAt: string }>();
    for (const run of runs) {
      for (const result of run.results) {
        if (!result.executedAt || result.status === 'not_run') continue;
        const current = latest.get(result.testCaseId);
        const candidateAt = result.executedAt;
        if (!current || candidateAt > current.executedAt || (candidateAt === current.executedAt && run.startedAt > current.runStartedAt)) {
          latest.set(result.testCaseId, { status: result.status, executedAt: candidateAt, runStartedAt: run.startedAt });
        }
      }
    }

    const caseById = new Map(cases.map((item) => [item.id, item]));
    const rows: TraceabilityRequirementRow[] = requirements.map((requirement) => {
      const linked = cases.filter((item) => item.requirementIds.includes(requirement.id));
      const linkedIds = new Set(linked.map((item) => item.id));
      const latestResults: Record<string, TestResultStatus | 'not_run'> = {};
      for (const item of linked) latestResults[item.id] = latest.get(item.id)?.status ?? 'not_run';
      const linkedDefects = defects.filter(
        (defect) => defect.requirementId === requirement.id || (defect.testCaseId !== null && linkedIds.has(defect.testCaseId)),
      );
      const covered = linked.length > 0;
      const statuses = Object.values(latestResults);
      let coverageStatus: CoverageStatus;
      if (!covered) coverageStatus = 'not_covered';
      else if (statuses.some((status) => status === 'failed')) coverageStatus = 'failing';
      else if (statuses.every((status) => status === 'not_run')) coverageStatus = 'not_run';
      else coverageStatus = 'covered';
      return {
        requirement,
        testCases: linked.map((item) => ({ id: item.id, code: item.code, title: item.title, automationStatus: item.automationStatus })),
        latestResults,
        defectIds: linkedDefects.map((defect) => defect.id),
        defectCodes: linkedDefects.map((defect) => defect.code),
        covered,
        coverageStatus,
      };
    });

    const coveredRequirements = rows.filter((row) => row.covered).length;
    const linkedCaseIds = new Set<string>();
    for (const item of cases) if (item.requirementIds.length > 0) linkedCaseIds.add(item.id);
    const uncoveredTestCases = cases
      .filter((item) => item.requirementIds.length === 0)
      .map((item) => ({ id: item.id, code: item.code, title: item.title, projectId: item.projectId }))
      .sort((a, b) => a.code.localeCompare(b.code));
    const orphanDefects = defects
      .filter((defect) => defect.requirementId === null && defect.testCaseId === null && (defect.testRunId === null || !caseById.has(defect.testRunId)))
      .map((defect) => ({ id: defect.id, code: defect.code, title: defect.title, status: defect.status }));

    return {
      projectId: projectId ?? null,
      generatedAt: new Date().toISOString(),
      requirements: rows,
      uncoveredTestCases,
      orphanDefects,
      summary: {
        totalRequirements: rows.length,
        coveredRequirements,
        coveragePercent: rows.length > 0 ? round((coveredRequirements / rows.length) * 100, 1) : 0,
        failingRequirements: rows.filter((row) => row.coverageStatus === 'failing').length,
        notRunRequirements: rows.filter((row) => row.coverageStatus === 'not_run').length,
        totalTestCases: cases.length,
        linkedTestCases: linkedCaseIds.size,
        totalDefects: defects.length,
      },
    };
  }

  /** Build the consolidated QA report for a project, a plan, or the whole workspace. */
  async report(options: QaReportOptions = {}): Promise<QaReport> {
    const now = new Date();
    const nowMs = now.getTime();
    const periodDays = Math.max(1, Math.min(365, Math.floor(options.periodDays ?? 30)));
    const periodStart = nowMs - periodDays * 86_400_000;
    let projectId = options.projectId ?? null;
    const planId = options.planId ?? null;
    let plan: TestPlan | null = null;

    if (planId) {
      plan = (await this.database.collection<TestPlan>('test-plans').get(planId)) ?? null;
      if (!plan) throw AppError.notFound('Test plan', planId);
      projectId = plan.projectId;
    }
    if (projectId) {
      const project = await this.database.collection<Project>('projects').get(projectId);
      if (!project) throw AppError.notFound('Project', projectId);
    }

    const [allCases, allRuns, allDefects, trace] = await Promise.all([
      this.database.collection<TestCase>('test-cases').list(),
      this.database.collection<TestRun>('test-runs').list(),
      this.database.collection<Defect>('defects').list(),
      this.traceability(projectId),
    ]);
    const cases = projectId ? allCases.filter((item) => item.projectId === projectId) : allCases;
    const caseById = new Map(cases.map((item) => [item.id, item]));
    let runs = projectId ? allRuns.filter((item) => item.projectId === projectId) : allRuns;
    if (planId) runs = runs.filter((item) => item.planId === planId);
    const defects = projectId ? allDefects.filter((item) => item.projectId === projectId) : allDefects;

    const sortedRuns = runs.slice().sort((a, b) => (a.startedAt === b.startedAt ? 0 : a.startedAt < b.startedAt ? 1 : -1));
    const latestRun = sortedRuns[0] ?? null;

    // Aggregate execution across all considered runs.
    let total = 0;
    let passed = 0;
    let failed = 0;
    let blocked = 0;
    let skipped = 0;
    let notRun = 0;
    let durationSum = 0;
    let hasDuration = false;
    for (const run of runs) {
      for (const result of run.results) {
        total += 1;
        if (result.status === 'passed') passed += 1;
        else if (result.status === 'failed') failed += 1;
        else if (result.status === 'blocked') blocked += 1;
        else if (result.status === 'skipped') skipped += 1;
        else notRun += 1;
      }
      if (run.completedAt) {
        const diff = Date.parse(run.completedAt) - Date.parse(run.startedAt);
        if (Number.isFinite(diff) && diff >= 0) {
          durationSum += diff;
          hasDuration = true;
        }
      }
    }
    const executed = total - notRun;
    const decided = passed + failed;
    const passRate = decided > 0 ? round((passed / decided) * 100, 1) : null;
    const execution: RunSummary & { runCount: number } = {
      total,
      executed,
      passed,
      failed,
      blocked,
      skipped,
      notRun,
      passRate,
      executionRate: total > 0 ? round((executed / total) * 100, 1) : 0,
      durationMs: hasDuration ? durationSum : null,
      runCount: runs.length,
    };

    const blockedTests = latestRun
      ? latestRun.results
          .filter((result) => result.status === 'blocked')
          .map((result) => {
            const found = caseById.get(result.testCaseId);
            return { testCaseId: result.testCaseId, code: found?.code ?? '—', title: found?.title ?? 'Deleted test case' };
          })
      : [];
    const failedTests = latestRun
      ? latestRun.results
          .filter((result) => result.status === 'failed')
          .map((result) => {
            const found = caseById.get(result.testCaseId);
            return {
              testCaseId: result.testCaseId,
              code: found?.code ?? '—',
              title: found?.title ?? 'Deleted test case',
              severity: found?.severity ?? 'major',
              priority: found?.priority ?? 'medium',
              defectIds: result.defectIds,
            };
          })
      : [];

    // Regression subset: latest result per regression test case across the considered runs.
    const latestByCase = new Map<string, { status: TestResultStatus; at: string }>();
    for (const run of runs) {
      for (const result of run.results) {
        if (!result.executedAt || result.status === 'not_run') continue;
        const current = latestByCase.get(result.testCaseId);
        if (!current || result.executedAt > current.at) latestByCase.set(result.testCaseId, { status: result.status, at: result.executedAt });
      }
    }
    const regressionCaseIds = new Set<string>();
    for (const run of runs) for (const result of run.results) if (caseById.get(result.testCaseId)?.type === 'regression') regressionCaseIds.add(result.testCaseId);
    let regressionExecuted = 0;
    let regressionPassed = 0;
    let regressionFailed = 0;
    for (const caseId of regressionCaseIds) {
      const latestResult = latestByCase.get(caseId);
      if (!latestResult) continue;
      regressionExecuted += 1;
      if (latestResult.status === 'passed') regressionPassed += 1;
      else if (latestResult.status === 'failed') regressionFailed += 1;
    }
    const regressionDecided = regressionPassed + regressionFailed;
    const regression = {
      total: regressionCaseIds.size,
      executed: regressionExecuted,
      passed: regressionPassed,
      failed: regressionFailed,
      passRate: regressionDecided > 0 ? round((regressionPassed / regressionDecided) * 100, 1) : null,
    };

    const openDefects = defects.filter((defect) => OPEN_DEFECT_STATUSES.includes(defect.status));
    const closedDefects = defects.filter((defect) => CLOSED_DEFECT_STATUSES.includes(defect.status));
    const criticalOpen = openDefects.filter((defect) => defect.severity === 'critical' || defect.severity === 'blocker').length;
    const byStatus: Record<string, number> = {};
    const bySeverity: Record<string, number> = {};
    for (const defect of defects) {
      byStatus[defect.status] = (byStatus[defect.status] ?? 0) + 1;
      bySeverity[defect.severity] = (bySeverity[defect.severity] ?? 0) + 1;
    }
    const defectTrend: DefectTrendPoint[] = defectTrendPoints(defects, 30, now);
    const defectsSummary = {
      total: defects.length,
      open: openDefects.length,
      closed: closedDefects.length,
      criticalOpen,
      byStatus,
      bySeverity,
      openedInPeriod: defects.filter((defect) => Date.parse(defect.createdAt) >= periodStart).length,
      closedInPeriod: defects.filter((defect) => defect.closedAt !== null && Date.parse(defect.closedAt) >= periodStart).length,
    };

    const coverage = trace.summary;
    const requirementCoverage = {
      total: coverage.totalRequirements,
      covered: coverage.coveredRequirements,
      percent: coverage.coveragePercent,
      failing: coverage.failingRequirements,
      notRun: coverage.notRunRequirements,
    };

    /* ----------------------------- release quality ---------------------------- */
    const factors: QaReport['releaseQuality']['factors'] = [];
    const components: Array<{ value: number; weight: number }> = [];
    const hasAnyData = runs.length > 0 || defects.length > 0 || coverage.totalRequirements > 0 || cases.length > 0;
    if (execution.passRate !== null) {
      components.push({ value: execution.passRate, weight: 0.6 });
      factors.push({
        label: 'Pass rate',
        value: `${execution.passRate}% (${passed}/${passed + failed} decided tests)`,
        impact: execution.passRate >= 95 ? 'positive' : execution.passRate >= 80 ? 'neutral' : 'negative',
      });
    } else {
      factors.push({ label: 'Pass rate', value: 'No executed tests yet', impact: 'neutral' });
    }
    if (coverage.totalRequirements > 0) {
      components.push({ value: coverage.coveragePercent, weight: 0.2 });
      factors.push({
        label: 'Requirement coverage',
        value: `${coverage.coveragePercent}% (${coverage.coveredRequirements}/${coverage.totalRequirements})`,
        impact: coverage.coveragePercent >= 80 ? 'positive' : coverage.coveragePercent >= 50 ? 'neutral' : 'negative',
      });
    }
    if (hasAnyData) {
      const defectHealth = Math.max(0, 100 - openDefects.length * 8 - criticalOpen * 12);
      components.push({ value: defectHealth, weight: 0.2 });
      factors.push({
        label: 'Defect health',
        value: `${openDefects.length} open, ${criticalOpen} critical`,
        impact: criticalOpen > 0 || openDefects.length > 5 ? 'negative' : openDefects.length === 0 ? 'positive' : 'neutral',
      });
    }
    factors.push({
      label: 'Blocked tests',
      value: `${blockedTests.length} in latest run`,
      impact: blockedTests.length === 0 ? 'positive' : 'negative',
    });
    let score: number | null = null;
    if (hasAnyData && components.length > 0) {
      const weightSum = components.reduce((sum, item) => sum + item.weight, 0);
      score = Math.round(components.reduce((sum, item) => sum + item.value * item.weight, 0) / weightSum);
      score = Math.max(0, Math.min(100, score));
    }
    const grade: QaReport['releaseQuality']['grade'] = score === null ? 'N/A' : score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 60 ? 'D' : 'F';

    const history = sortedRuns
      .slice()
      .sort((a, b) => {
        const left = a.completedAt ?? a.startedAt;
        const right = b.completedAt ?? b.startedAt;
        return left === right ? 0 : left < right ? 1 : -1;
      })
      .slice(0, 10)
      .map((run) => {
        const summary = summarizeRun(run);
        return {
          runId: run.id,
          code: run.code,
          name: run.name,
          completedAt: run.completedAt,
          total: summary.total,
          passed: summary.passed,
          failed: summary.failed,
          passRate: summary.passRate,
        };
      });

    return {
      generatedAt: now.toISOString(),
      projectId,
      planId,
      planName: plan?.name ?? null,
      releaseVersion: plan?.releaseVersion ?? null,
      latestRun: latestRun
        ? { id: latestRun.id, code: latestRun.code, name: latestRun.name, status: latestRun.status, startedAt: latestRun.startedAt, completedAt: latestRun.completedAt }
        : null,
      execution,
      passRate,
      blocked: { count: blockedTests.length, tests: blockedTests },
      failedTests,
      regression,
      defects: defectsSummary,
      defectTrend,
      requirementCoverage,
      releaseQuality: { score, grade, factors },
      history,
      dataAvailability: { hasRuns: runs.length > 0, hasDefects: defects.length > 0, hasRequirements: coverage.totalRequirements > 0 },
    };
  }
}
