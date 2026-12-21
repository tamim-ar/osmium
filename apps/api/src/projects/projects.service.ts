import { Injectable } from '@nestjs/common';
import {
  OPEN_DEFECT_STATUSES,
  ProjectCreateInputSchema,
  ProjectUpdateInputSchema,
  type Defect,
  type Environment,
  type Project,
  type ProjectCreateInput,
  type ProjectDeleteImpact,
  type ProjectListQuery,
  type ProjectUpdateInput,
  type ProjectWithRelations,
  type Repository,
  type Requirement,
  type TestCase,
  type TestPlan,
  type TestRun,
  type TestSuite,
} from '@nexora/types';
import { AppError, ErrorCodes, newId, nowIso } from '@nexora/shared';
import { DatabaseService } from '../database/database.module';
import { ActivityService } from '../activity/activity.module';
import { parseOrThrow, requireConfirm } from '../common/zod';
import { byNewest, matchesAnyGlob } from '../common/helpers';

export function runPassRate(run: Pick<TestRun, 'results'>): number | null {
  let passed = 0;
  let failed = 0;
  for (const result of run.results) {
    if (result.status === 'passed') passed += 1;
    else if (result.status === 'failed') failed += 1;
  }
  const total = passed + failed;
  if (total === 0) return null;
  return Math.round((passed / total) * 1000) / 10;
}

interface ProjectDatasets {
  repositories: Repository[];
  requirements: Requirement[];
  testCases: TestCase[];
  testPlans: TestPlan[];
  testSuites: TestSuite[];
  testRuns: TestRun[];
  defects: Defect[];
  environments: Environment[];
}

@Injectable()
export class ProjectsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly activity: ActivityService,
  ) {}

  private async loadDatasets(): Promise<ProjectDatasets> {
    const [repositories, requirements, testCases, testPlans, testSuites, testRuns, defects, environments] = await Promise.all([
      this.database.collection<Repository>('repositories').list(),
      this.database.collection<Requirement>('requirements').list(),
      this.database.collection<TestCase>('test-cases').list(),
      this.database.collection<TestPlan>('test-plans').list(),
      this.database.collection<TestSuite>('test-suites').list(),
      this.database.collection<TestRun>('test-runs').list(),
      this.database.collection<Defect>('defects').list(),
      this.database.collection<Environment>('environments').list(),
    ]);
    return { repositories, requirements, testCases, testPlans, testSuites, testRuns, defects, environments };
  }

  private enrich(project: Project, data: ProjectDatasets): ProjectWithRelations {
    const repositories = data.repositories.filter((repo) => repo.projectId === project.id);
    const requirements = data.requirements.filter((item) => item.projectId === project.id);
    const testCases = data.testCases.filter((item) => item.projectId === project.id);
    const testPlans = data.testPlans.filter((item) => item.projectId === project.id);
    const testSuites = data.testSuites.filter((item) => item.projectId === project.id);
    const testRuns = data.testRuns.filter((item) => item.projectId === project.id);
    const defects = data.defects.filter((item) => item.projectId === project.id);
    const environments = data.environments.filter((item) => item.projectId === project.id);
    const openDefects = defects.filter((defect) => OPEN_DEFECT_STATUSES.includes(defect.status));
    const openDefectsBySeverity: Record<string, number> = {};
    for (const defect of openDefects) openDefectsBySeverity[defect.severity] = (openDefectsBySeverity[defect.severity] ?? 0) + 1;
    const latestRun = [...testRuns].sort(byNewest((run) => run.completedAt ?? run.startedAt))[0] ?? null;
    const timestamps = [project.updatedAt, ...repositories.map((r) => r.updatedAt), ...testRuns.map((r) => r.updatedAt), ...defects.map((d) => d.updatedAt)].sort();
    return {
      ...project,
      repositories: repositories.map((repo) => ({
        id: repo.id,
        name: repo.name,
        origin: repo.origin,
        fullName: repo.github?.fullName ?? null,
        defaultBranch: repo.github?.defaultBranch ?? repo.local?.branch ?? null,
        mapped: Boolean(repo.local),
        private: repo.github ? repo.github.private : null,
        language: repo.github?.language ?? null,
      })),
      stats: {
        repositories: repositories.length,
        requirements: requirements.length,
        testCases: testCases.length,
        testPlans: testPlans.length,
        testSuites: testSuites.length,
        testRuns: testRuns.length,
        openDefects: openDefects.length,
        criticalDefects: openDefects.filter((defect) => defect.severity === 'critical' || defect.severity === 'blocker').length,
        openDefectsBySeverity,
        environments: environments.length,
        environmentsDown: environments.filter((env) => env.status === 'down').length,
        latestPassRate: latestRun ? runPassRate(latestRun) : null,
        lastActivityAt: timestamps[timestamps.length - 1] ?? project.updatedAt,
      },
    };
  }

  async list(query: ProjectListQuery = {}): Promise<ProjectWithRelations[]> {
    const includeArchived = query.includeArchived === 'true';
    const all = await this.database.collection<Project>('projects').list();
    const data = await this.loadDatasets();
    let items = all;
    if (!includeArchived) items = items.filter((project) => project.status !== 'archived');
    if (query.status) items = items.filter((project) => project.status === query.status);
    if (query.category) items = items.filter((project) => project.category === query.category);
    if (query.tag) items = items.filter((project) => project.tags.includes(query.tag as string));
    const needle = query.search?.trim().toLowerCase();
    if (needle) {
      items = items.filter((project) =>
        `${project.name} ${project.key ?? ''} ${project.description} ${project.tags.join(' ')} ${project.customCategory ?? ''}`.toLowerCase().includes(needle),
      );
    }
    return items.sort(byNewest((project) => project.updatedAt)).map((project) => this.enrich(project, data));
  }

  async requireProject(id: string): Promise<Project> {
    const project = await this.database.collection<Project>('projects').get(id);
    if (!project) throw AppError.notFound('Project', id);
    return project;
  }

  async get(id: string): Promise<ProjectWithRelations> {
    const project = await this.requireProject(id);
    const data = await this.loadDatasets();
    return this.enrich(project, data);
  }

  private async assertUniqueKey(key: string | null | undefined, excludeId?: string): Promise<void> {
    if (!key) return;
    const all = await this.database.collection<Project>('projects').list();
    const conflict = all.find((project) => project.id !== excludeId && project.key === key);
    if (conflict) {
      throw new AppError(`Project key '${key}' is already used by '${conflict.name}'. Choose another key.`, {
        code: ErrorCodes.CONFLICT,
        status: 409,
        details: { field: 'key', existingProjectId: conflict.id },
      });
    }
  }

  async create(input: ProjectCreateInput): Promise<ProjectWithRelations> {
    const parsed = parseOrThrow(ProjectCreateInputSchema, input, 'Invalid project');
    await this.assertUniqueKey(parsed.key ?? null);
    const now = nowIso();
    const project: Project = {
      id: newId('prj'),
      name: parsed.name,
      key: parsed.key ?? null,
      description: parsed.description ?? '',
      category: parsed.category,
      customCategory: parsed.category === 'custom' ? parsed.customCategory ?? null : null,
      status: parsed.status ?? 'active',
      tags: parsed.tags ?? [],
      color: parsed.color ?? null,
      createdAt: now,
      updatedAt: now,
      archivedAt: parsed.status === 'archived' ? now : null,
    };
    await this.database.collection<Project>('projects').insert(project);
    await this.activity.record({
      type: 'project.created',
      entityType: 'project',
      entityId: project.id,
      projectId: project.id,
      summary: `Created project '${project.name}'`,
    });
    return this.get(project.id);
  }

  async update(id: string, input: ProjectUpdateInput): Promise<ProjectWithRelations> {
    const patch = parseOrThrow(ProjectUpdateInputSchema, input, 'Invalid project update');
    const existing = await this.requireProject(id);
    if (patch.key !== undefined) await this.assertUniqueKey(patch.key, id);
    const now = nowIso();
    const nextStatus = patch.status ?? existing.status;
    const updated: Project = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.key !== undefined ? { key: patch.key } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.category !== undefined ? { category: patch.category } : {}),
      ...(patch.customCategory !== undefined ? { customCategory: patch.customCategory } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
      ...(patch.color !== undefined ? { color: patch.color } : {}),
      status: nextStatus,
      archivedAt: nextStatus === 'archived' ? existing.archivedAt ?? now : null,
      updatedAt: now,
    };
    if (updated.category !== 'custom') updated.customCategory = null;
    await this.database.collection<Project>('projects').update(id, updated);
    await this.activity.record({
      type: 'project.updated',
      entityType: 'project',
      entityId: id,
      projectId: id,
      summary: `Updated project '${updated.name}'`,
      metadata: { fields: Object.keys(patch) },
    });
    return this.get(id);
  }

  async deleteImpact(id: string): Promise<ProjectDeleteImpact> {
    await this.requireProject(id);
    const data = await this.loadDatasets();
    return {
      projectId: id,
      counts: {
        repositories: data.repositories.filter((item) => item.projectId === id).length,
        requirements: data.requirements.filter((item) => item.projectId === id).length,
        testPlans: data.testPlans.filter((item) => item.projectId === id).length,
        testSuites: data.testSuites.filter((item) => item.projectId === id).length,
        testCases: data.testCases.filter((item) => item.projectId === id).length,
        testRuns: data.testRuns.filter((item) => item.projectId === id).length,
        defects: data.defects.filter((item) => item.projectId === id).length,
        environments: data.environments.filter((item) => item.projectId === id).length,
      },
    };
  }

  /**
   * Delete a project and its project-owned QA records. Frameworks are retained (detached,
   * `projectId = null`) because they can carry local mappings and GitHub metadata.
   */
  async remove(id: string, confirm: unknown) {
    const project = await this.requireProject(id);
    requireConfirm(confirm, 'Deleting a project and its QA data is permanent and requires explicit confirmation (confirm=true).');
    const owned = ['requirements', 'test-plans', 'test-suites', 'test-cases', 'test-runs', 'defects', 'environments'] as const;
    const counts: Record<string, number> = {};
    let detachedRepositories = 0;
    await this.database.transaction(['projects', 'repositories', ...owned], (tx) => {
      for (const name of owned) {
        const col = tx.collection<{ id: string; projectId?: string | null }>(name);
        const all = col.getAll();
        const keep = all.filter((item) => item.projectId !== id);
        counts[name] = all.length - keep.length;
        if (counts[name]) col.setAll(keep);
      }
      const repos = tx.collection<Repository>('repositories');
      for (const repo of repos.getAll()) {
        if (repo.projectId === id) {
          repo.projectId = null;
          repo.updatedAt = nowIso();
          detachedRepositories += 1;
        }
      }
      tx.collection<Project>('projects').remove(id);
    });
    await this.activity.record({
      type: 'project.deleted',
      entityType: 'project',
      entityId: id,
      summary: `Deleted project '${project.name}'`,
      metadata: { counts, detachedRepositories },
    });
    return { deleted: true, id, detachedRepositories, counts };
  }
}

export { matchesAnyGlob };
