import { Injectable } from '@nestjs/common';
import {
  DEFECT_TRANSITIONS,
  DefectCommentInputSchema,
  DefectCreateInputSchema,
  DefectStatusChangeInputSchema,
  DefectUpdateInputSchema,
  OPEN_DEFECT_STATUSES,
  type Defect,
  type DefectComment,
  type DefectCommentInput,
  type DefectCreateInput,
  type DefectHistoryEntry,
  type DefectListQuery,
  type DefectStats,
  type DefectStatus,
  type DefectStatusChangeInput,
  type DefectUpdateInput,
  type Environment,
  type Project,
  type Requirement,
  type TestCase,
  type TestRun,
} from '@nexora/types';
import { AppError, ErrorCodes, newId, nowIso } from '@nexora/shared';
import { DatabaseService, CountersService } from '../database/database.module';
import { ActivityService, NotificationsService } from '../activity/activity.module';
import { parseOrThrow, requireConfirm } from '../common/zod';
import { byNewest } from '../common/helpers';
import { buildDefectStats, isClosedDefect, isOpenDefect } from './defect-trend';

const FINAL_CLOSED: DefectStatus[] = ['closed', 'rejected'];

@Injectable()
export class DefectsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly counters: CountersService,
    private readonly activity: ActivityService,
    private readonly notifications: NotificationsService,
  ) {}

  private historyEntry(actor: string, action: string, field: string | null = null, from: string | null = null, to: string | null = null): DefectHistoryEntry {
    return { id: newId('his'), at: nowIso(), actor: actor.slice(0, 80), action, field, from, to };
  }

  async list(query: DefectListQuery = {}): Promise<Defect[]> {
    let items = await this.database.collection<Defect>('defects').list();
    if (query.projectId) items = items.filter((item) => item.projectId === query.projectId);
    if (query.status) items = items.filter((item) => item.status === query.status);
    if (query.severity) items = items.filter((item) => item.severity === query.severity);
    if (query.priority) items = items.filter((item) => item.priority === query.priority);
    if (query.testCaseId) items = items.filter((item) => item.testCaseId === query.testCaseId);
    if (query.environmentId) items = items.filter((item) => item.environmentId === query.environmentId);
    if (query.openOnly === 'true') items = items.filter(isOpenDefect);
    else if (query.openOnly === 'false') items = items.filter(isClosedDefect);
    const needle = query.search?.trim().toLowerCase();
    if (needle) {
      items = items.filter((item) =>
        `${item.code} ${item.title} ${item.description} ${item.assignee ?? ''} ${item.labels.join(' ')} ${item.environmentText}`.toLowerCase().includes(needle),
      );
    }
    return items.sort(byNewest((item) => item.updatedAt));
  }

  async require(id: string): Promise<Defect> {
    const defect = await this.database.collection<Defect>('defects').get(id);
    if (!defect) throw AppError.notFound('Defect', id);
    return defect;
  }

  get(id: string): Promise<Defect> {
    return this.require(id);
  }

  private async validateRefs(input: {
    projectId?: string | null;
    environmentId?: string | null;
    testCaseId?: string | null;
    testRunId?: string | null;
    requirementId?: string | null;
  }): Promise<void> {
    if (input.projectId) {
      const project = await this.database.collection<Project>('projects').get(input.projectId);
      if (!project) throw AppError.notFound('Project', input.projectId);
    }
    if (input.environmentId) {
      const env = await this.database.collection<Environment>('environments').get(input.environmentId);
      if (!env) throw AppError.validation(`Environment '${input.environmentId}' does not exist.`);
    }
    if (input.testCaseId) {
      const testCase = await this.database.collection<TestCase>('test-cases').get(input.testCaseId);
      if (!testCase) throw AppError.validation(`Test case '${input.testCaseId}' does not exist.`);
    }
    if (input.testRunId) {
      const run = await this.database.collection<TestRun>('test-runs').get(input.testRunId);
      if (!run) throw AppError.validation(`Test run '${input.testRunId}' does not exist.`);
    }
    if (input.requirementId) {
      const requirement = await this.database.collection<Requirement>('requirements').get(input.requirementId);
      if (!requirement) throw AppError.validation(`Requirement '${input.requirementId}' does not exist.`);
    }
  }

  async create(input: DefectCreateInput): Promise<Defect> {
    const parsed = parseOrThrow(DefectCreateInputSchema, input, 'Invalid defect');
    await this.validateRefs(parsed);
    const reporter = parsed.reporter ?? 'local-user';
    const now = nowIso();
    const defect = await this.database.transaction(['defects', 'counters'], (tx) => {
      const code = this.counters.next(tx, 'BUG');
      const record: Defect = {
        id: newId('bug'),
        code,
        projectId: parsed.projectId ?? null,
        title: parsed.title,
        description: parsed.description ?? '',
        severity: parsed.severity ?? 'major',
        priority: parsed.priority ?? 'medium',
        status: parsed.status ?? 'new',
        reproductionSteps: parsed.reproductionSteps ?? [],
        expectedResult: parsed.expectedResult ?? '',
        actualResult: parsed.actualResult ?? '',
        environmentId: parsed.environmentId ?? null,
        environmentText: parsed.environmentText ?? '',
        browser: parsed.browser ?? '',
        deviceInfo: parsed.deviceInfo ?? '',
        attachments: parsed.attachments ?? [],
        testCaseId: parsed.testCaseId ?? null,
        testRunId: parsed.testRunId ?? null,
        requirementId: parsed.requirementId ?? null,
        commitSha: parsed.commitSha ?? null,
        assignee: parsed.assignee ?? null,
        reporter,
        labels: parsed.labels ?? [],
        comments: [],
        history: [this.historyEntry(reporter, 'created', 'status', null, parsed.status ?? 'new')],
        createdAt: now,
        updatedAt: now,
        resolvedAt: null,
        closedAt: FINAL_CLOSED.includes(parsed.status ?? 'new') ? now : null,
      };
      tx.collection<Defect>('defects').insert(record);
      return record;
    });
    await this.activity.record({
      type: 'defect.created',
      entityType: 'defect',
      entityId: defect.id,
      projectId: defect.projectId,
      actor: reporter,
      summary: `Created defect ${defect.code}: ${defect.title} (${defect.severity})`,
    });
    if (defect.severity === 'critical' || defect.severity === 'blocker') {
      await this.notifications.create({
        type: 'defect',
        severity: 'warning',
        title: `${defect.severity === 'blocker' ? 'Blocker' : 'Critical'} defect ${defect.code}`,
        message: defect.title,
        link: `/qa/defects/detail?id=${defect.id}`,
        metadata: { defectId: defect.id, projectId: defect.projectId },
      });
    }
    return defect;
  }

  async update(id: string, input: DefectUpdateInput): Promise<Defect> {
    const patch = parseOrThrow(DefectUpdateInputSchema, input, 'Invalid defect update');
    const existing = await this.require(id);
    await this.validateRefs(patch);
    const actor = patch.actor ?? 'local-user';
    const now = nowIso();
    const history: DefectHistoryEntry[] = [];
    const fields: Array<[keyof DefectUpdateInput, keyof Defect, string]> = [
      ['title', 'title', 'title'],
      ['description', 'description', 'description'],
      ['severity', 'severity', 'severity'],
      ['priority', 'priority', 'priority'],
      ['reproductionSteps', 'reproductionSteps', 'reproductionSteps'],
      ['expectedResult', 'expectedResult', 'expectedResult'],
      ['actualResult', 'actualResult', 'actualResult'],
      ['environmentId', 'environmentId', 'environmentId'],
      ['environmentText', 'environmentText', 'environmentText'],
      ['browser', 'browser', 'browser'],
      ['deviceInfo', 'deviceInfo', 'deviceInfo'],
      ['attachments', 'attachments', 'attachments'],
      ['testCaseId', 'testCaseId', 'testCaseId'],
      ['testRunId', 'testRunId', 'testRunId'],
      ['requirementId', 'requirementId', 'requirementId'],
      ['commitSha', 'commitSha', 'commitSha'],
      ['assignee', 'assignee', 'assignee'],
      ['projectId', 'projectId', 'projectId'],
      ['labels', 'labels', 'labels'],
    ];
    for (const [patchKey, field, label] of fields) {
      const value = patch[patchKey];
      if (value === undefined) continue;
      const before = existing[field];
      const changed = Array.isArray(before) || (typeof before === 'object' && before !== null) ? JSON.stringify(before) !== JSON.stringify(value) : before !== value;
      if (!changed) continue;
      const from = before === null || before === undefined ? null : Array.isArray(before) ? before.join(', ').slice(0, 200) : String(before).slice(0, 200);
      const to = value === null || value === undefined ? null : Array.isArray(value) ? value.join(', ').slice(0, 200) : String(value).slice(0, 200);
      history.push(this.historyEntry(actor, 'updated', label, from, to));
    }
    if (history.length === 0) return existing;
    const updated: Defect = {
      ...existing,
      ...(patch.projectId !== undefined ? { projectId: patch.projectId } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.severity !== undefined ? { severity: patch.severity } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      ...(patch.reproductionSteps !== undefined ? { reproductionSteps: patch.reproductionSteps } : {}),
      ...(patch.expectedResult !== undefined ? { expectedResult: patch.expectedResult } : {}),
      ...(patch.actualResult !== undefined ? { actualResult: patch.actualResult } : {}),
      ...(patch.environmentId !== undefined ? { environmentId: patch.environmentId } : {}),
      ...(patch.environmentText !== undefined ? { environmentText: patch.environmentText } : {}),
      ...(patch.browser !== undefined ? { browser: patch.browser } : {}),
      ...(patch.deviceInfo !== undefined ? { deviceInfo: patch.deviceInfo } : {}),
      ...(patch.attachments !== undefined ? { attachments: patch.attachments } : {}),
      ...(patch.testCaseId !== undefined ? { testCaseId: patch.testCaseId } : {}),
      ...(patch.testRunId !== undefined ? { testRunId: patch.testRunId } : {}),
      ...(patch.requirementId !== undefined ? { requirementId: patch.requirementId } : {}),
      ...(patch.commitSha !== undefined ? { commitSha: patch.commitSha } : {}),
      ...(patch.assignee !== undefined ? { assignee: patch.assignee } : {}),
      ...(patch.labels !== undefined ? { labels: patch.labels } : {}),
      history: [...existing.history, ...history].slice(-1000),
      updatedAt: now,
    };
    const saved = await this.database.collection<Defect>('defects').update(id, updated);
    await this.activity.record({
      type: 'defect.updated',
      entityType: 'defect',
      entityId: id,
      projectId: saved.projectId,
      actor,
      summary: `Updated defect ${saved.code}`,
      metadata: { fields: history.map((entry) => entry.field).filter(Boolean) },
    });
    return saved;
  }

  async changeStatus(id: string, input: DefectStatusChangeInput): Promise<Defect> {
    const parsed = parseOrThrow(DefectStatusChangeInputSchema, input, 'Invalid defect status change');
    const existing = await this.require(id);
    if (parsed.status === existing.status) return existing;
    const allowed = DEFECT_TRANSITIONS[existing.status] ?? [];
    if (!allowed.includes(parsed.status)) {
      throw AppError.conflict(
        `Cannot move defect ${existing.code} from '${existing.status}' to '${parsed.status}'. Allowed next statuses: ${allowed.join(', ') || 'none'}.`,
        ErrorCodes.INVALID_TRANSITION,
      );
    }
    const actor = parsed.actor ?? 'local-user';
    const now = nowIso();
    const history = [this.historyEntry(actor, 'status_changed', 'status', existing.status, parsed.status)];
    if (parsed.note) history.push(this.historyEntry(actor, 'note', null, null, parsed.note));
    const updated: Defect = {
      ...existing,
      status: parsed.status,
      resolvedAt: parsed.status === 'fixed' || parsed.status === 'verified' || parsed.status === 'closed' ? existing.resolvedAt ?? now : parsed.status === 'reopened' || parsed.status === 'open' || parsed.status === 'in_progress' ? null : existing.resolvedAt,
      closedAt: parsed.status === 'closed' || parsed.status === 'rejected' ? now : null,
      history: [...existing.history, ...history].slice(-1000),
      updatedAt: now,
    };
    const saved = await this.database.collection<Defect>('defects').update(id, updated);
    await this.activity.record({
      type: 'defect.status_changed',
      entityType: 'defect',
      entityId: id,
      projectId: saved.projectId,
      actor,
      summary: `Defect ${saved.code}: ${existing.status} → ${parsed.status}`,
    });
    return saved;
  }

  async addComment(id: string, input: DefectCommentInput): Promise<Defect> {
    const parsed = parseOrThrow(DefectCommentInputSchema, input, 'Invalid comment');
    const existing = await this.require(id);
    const now = nowIso();
    const author = parsed.author ?? 'local-user';
    const comment: DefectComment = { id: newId('cmt'), author, body: parsed.body, createdAt: now };
    const updated: Defect = {
      ...existing,
      comments: [...existing.comments, comment].slice(-500),
      history: [...existing.history, this.historyEntry(author, 'commented')].slice(-1000),
      updatedAt: now,
    };
    const saved = await this.database.collection<Defect>('defects').update(id, updated);
    await this.activity.record({
      type: 'defect.commented',
      entityType: 'defect',
      entityId: id,
      projectId: saved.projectId,
      actor: author,
      summary: `Commented on defect ${saved.code}`,
    });
    return saved;
  }

  async remove(id: string, confirm: unknown): Promise<{ deleted: boolean; id: string; detachedResults: number }> {
    const existing = await this.require(id);
    requireConfirm(confirm, `Deleting defect ${existing.code} is permanent. Pass confirm=true to proceed.`);
    let detachedResults = 0;
    await this.database.transaction(['defects', 'test-runs'], (tx) => {
      const runs = tx.collection<TestRun>('test-runs');
      for (const run of runs.getAll()) {
        for (const result of run.results) {
          if (result.defectIds.includes(id)) {
            result.defectIds = result.defectIds.filter((defectId) => defectId !== id);
            detachedResults += 1;
          }
        }
      }
      tx.collection<Defect>('defects').remove(id);
    });
    await this.activity.record({
      type: 'defect.deleted',
      entityType: 'defect',
      entityId: id,
      projectId: existing.projectId,
      summary: `Deleted defect ${existing.code}`,
      metadata: { detachedResults },
    });
    return { deleted: true, id, detachedResults };
  }

  async stats(projectId?: string, days = 30): Promise<DefectStats> {
    let defects = await this.database.collection<Defect>('defects').list();
    if (projectId) defects = defects.filter((item) => item.projectId === projectId);
    return buildDefectStats(defects, days);
  }

  /** Open defects by severity (used by project/dashboard views). */
  static openBySeverity(defects: Defect[]): Record<string, number> {
    const out: Record<string, number> = {};
    for (const defect of defects) {
      if (!OPEN_DEFECT_STATUSES.includes(defect.status)) continue;
      out[defect.severity] = (out[defect.severity] ?? 0) + 1;
    }
    return out;
  }
}
