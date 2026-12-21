import { Injectable } from '@nestjs/common';
import {
  RequirementCreateInputSchema,
  RequirementUpdateInputSchema,
  type Defect,
  type Requirement,
  type RequirementCreateInput,
  type RequirementUpdateInput,
  type TestCase,
} from '@nexora/types';
import { AppError, newId, nowIso } from '@nexora/shared';
import { DatabaseService, CountersService } from '../database/database.module';
import { ActivityService } from '../activity/activity.module';
import { ProjectsService } from '../projects/projects.service';
import { parseOrThrow, requireConfirm } from '../common/zod';
import { byNewest, byOldest } from '../common/helpers';

export interface RequirementListOptions {
  projectId?: string;
  status?: string;
  priority?: string;
  search?: string;
}

@Injectable()
export class RequirementsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly counters: CountersService,
    private readonly projects: ProjectsService,
    private readonly activity: ActivityService,
  ) {}

  async list(options: RequirementListOptions = {}): Promise<Requirement[]> {
    let items = await this.database.collection<Requirement>('requirements').list();
    if (options.projectId) items = items.filter((item) => item.projectId === options.projectId);
    if (options.status) items = items.filter((item) => item.status === options.status);
    if (options.priority) items = items.filter((item) => item.priority === options.priority);
    const needle = options.search?.trim().toLowerCase();
    if (needle) items = items.filter((item) => `${item.code} ${item.title} ${item.description} ${item.source ?? ''}`.toLowerCase().includes(needle));
    return items.sort(byNewest((item) => item.updatedAt));
  }

  async require(id: string): Promise<Requirement> {
    const item = await this.database.collection<Requirement>('requirements').get(id);
    if (!item) throw AppError.notFound('Requirement', id);
    return item;
  }

  get(id: string): Promise<Requirement> {
    return this.require(id);
  }

  async create(input: RequirementCreateInput): Promise<Requirement> {
    const parsed = parseOrThrow(RequirementCreateInputSchema, input, 'Invalid requirement');
    await this.projects.requireProject(parsed.projectId);
    const now = nowIso();
    const requirement = await this.database.transaction(['requirements', 'counters'], (tx) => {
      const code = this.counters.next(tx, 'REQ');
      const record: Requirement = {
        id: newId('req'),
        projectId: parsed.projectId,
        code,
        title: parsed.title,
        description: parsed.description ?? '',
        priority: parsed.priority ?? 'medium',
        status: parsed.status ?? 'draft',
        acceptanceCriteria: parsed.acceptanceCriteria ?? [],
        source: parsed.source ?? null,
        createdAt: now,
        updatedAt: now,
      };
      tx.collection<Requirement>('requirements').insert(record);
      return record;
    });
    await this.activity.record({
      type: 'requirement.created',
      entityType: 'requirement',
      entityId: requirement.id,
      projectId: requirement.projectId,
      summary: `Created requirement ${requirement.code}: ${requirement.title}`,
    });
    return requirement;
  }

  async update(id: string, input: RequirementUpdateInput): Promise<Requirement> {
    const patch = parseOrThrow(RequirementUpdateInputSchema, input, 'Invalid requirement update');
    const existing = await this.require(id);
    const updated: Requirement = {
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.acceptanceCriteria !== undefined ? { acceptanceCriteria: patch.acceptanceCriteria } : {}),
      ...(patch.source !== undefined ? { source: patch.source } : {}),
      updatedAt: nowIso(),
    };
    const saved = await this.database.collection<Requirement>('requirements').update(id, updated);
    await this.activity.record({
      type: 'requirement.updated',
      entityType: 'requirement',
      entityId: id,
      projectId: saved.projectId,
      summary: `Updated requirement ${saved.code}`,
      metadata: { fields: Object.keys(patch) },
    });
    return saved;
  }

  async remove(id: string, confirm: unknown): Promise<{ deleted: boolean; id: string; unlinkedTestCases: number; unlinkedDefects: number }> {
    const existing = await this.require(id);
    requireConfirm(confirm, 'Deleting a requirement is permanent and unlinks its test cases and defects. Pass confirm=true to proceed.');
    let unlinkedTestCases = 0;
    let unlinkedDefects = 0;
    await this.database.transaction(['requirements', 'test-cases', 'defects'], (tx) => {
      const cases = tx.collection<TestCase>('test-cases');
      for (const testCase of cases.getAll()) {
        if (testCase.requirementIds.includes(id)) {
          testCase.requirementIds = testCase.requirementIds.filter((reqId) => reqId !== id);
          testCase.updatedAt = nowIso();
          unlinkedTestCases += 1;
        }
      }
      const defects = tx.collection<Defect>('defects');
      for (const defect of defects.getAll()) {
        if (defect.requirementId === id) {
          defect.requirementId = null;
          defect.updatedAt = nowIso();
          unlinkedDefects += 1;
        }
      }
      tx.collection<Requirement>('requirements').remove(id);
    });
    await this.activity.record({
      type: 'requirement.deleted',
      entityType: 'requirement',
      entityId: id,
      projectId: existing.projectId,
      summary: `Deleted requirement ${existing.code}`,
      metadata: { unlinkedTestCases, unlinkedDefects },
    });
    return { deleted: true, id, unlinkedTestCases, unlinkedDefects };
  }

  /** Requirements sorted by code (used for matrix views). */
  static byCode(a: Requirement, b: Requirement): number {
    return byOldest((item: Requirement) => item.createdAt)(a, b) || a.code.localeCompare(b.code);
  }
}
