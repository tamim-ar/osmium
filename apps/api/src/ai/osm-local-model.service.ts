import { Injectable } from '@nestjs/common';
import type {
  ActivityEvent,
  AutomationJob,
  Defect,
  Environment,
  OsmFeedbackInput,
  OsmMemoryCreateInput,
  OsmMemoryEntry,
  Project,
  Repository,
  Requirement,
  TestCase,
  TestPlan,
  TestRun,
} from '@nexora/types';
import { OSM_MODEL_ID } from '@nexora/types';
import { AppError, newId, nowIso } from '@nexora/shared';
import { DatabaseService } from '../database/database.module';
import { ActivityService } from '../activity/activity.module';
import { byNewest } from '../common/helpers';

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'it', 'its', 'this', 'that',
  'these', 'those', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from',
  'as', 'about', 'and', 'or', 'but', 'if', 'so', 'not', 'no', 'can', 'could',
  'do', 'does', 'did', 'have', 'has', 'had', 'will', 'would', 'should', 'what',
  'which', 'who', 'where', 'when', 'why', 'how', 'please', 'tell', 'show', 'give',
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

function uniqueTokens(text: string): string[] {
  return [...new Set(tokenize(text))].slice(0, 60);
}

function scoreMatch(queryTokens: string[], queryLower: string, text: string, keywords: string[]): number {
  if (queryTokens.length === 0) return 0;
  const hayLower = text.toLowerCase();
  const hayTokens = new Set([...tokenize(text), ...keywords.map((k) => k.toLowerCase())]);
  let hits = 0;
  let partialHits = 0;
  for (const token of queryTokens) {
    if (hayTokens.has(token)) {
      hits += 1;
    } else if (token.length >= 4 && hayLower.includes(token)) {
      partialHits += 0.5;
    }
  }
  let score = (hits + partialHits) / queryTokens.length;
  if (queryLower.length >= 6 && hayLower.includes(queryLower)) {
    score += 0.45;
  }
  return score;
}

interface SystemSnapshot {
  projects: Project[];
  repositories: Repository[];
  requirements: Requirement[];
  testPlans: TestPlan[];
  testCases: TestCase[];
  testRuns: TestRun[];
  defects: Defect[];
  environments: Environment[];
  jobs: AutomationJob[];
  activity: ActivityEvent[];
}

export interface OsmAnswerResult {
  answer: string;
  matchedMemoryIds: string[];
  model: typeof OSM_MODEL_ID;
}

@Injectable()
export class OsmLocalModelService {
  constructor(
    private readonly database: DatabaseService,
    private readonly activity: ActivityService,
  ) {}

  /* --------------------------------- memory ---------------------------------- */

  async listMemory(): Promise<OsmMemoryEntry[]> {
    const items = await this.database.collection<OsmMemoryEntry>('osm-memory').list();
    return items.sort(byNewest((item) => item.updatedAt));
  }

  async teach(input: OsmMemoryCreateInput, source: 'taught' | 'feedback' | 'system' = 'taught'): Promise<OsmMemoryEntry> {
    const question = input.question.trim();
    const answer = input.answer.trim();
    if (question.length < 2 || answer.length < 2) {
      throw AppError.validation('Provide both a question/topic and an answer to teach OSM 1.0.');
    }
    const keywords = uniqueTokens(`${question} ${answer}`);
    const now = nowIso();
    const entry: OsmMemoryEntry = {
      id: newId('osm'),
      question,
      answer,
      keywords,
      source,
      helpfulCount: source === 'feedback' ? 1 : 0,
      unhelpfulCount: 0,
      useCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    await this.database.collection<OsmMemoryEntry>('osm-memory').insert(entry);
    await this.activity.record({
      type: 'osm.memory_added',
      entityType: 'osm-memory',
      entityId: entry.id,
      summary: `Taught OSM 1.0: ${question.slice(0, 80)}`,
    });
    return entry;
  }

  async deleteMemory(id: string): Promise<{ deleted: true; id: string }> {
    const existing = await this.database.collection<OsmMemoryEntry>('osm-memory').get(id);
    if (!existing) throw AppError.notFound('OSM memory entry', id);
    await this.database.collection<OsmMemoryEntry>('osm-memory').remove(id);
    return { deleted: true, id };
  }

  async recordFeedback(memoryId: string, input: OsmFeedbackInput): Promise<OsmMemoryEntry> {
    const col = this.database.collection<OsmMemoryEntry>('osm-memory');
    const existing = await col.get(memoryId);
    if (!existing) throw AppError.notFound('OSM memory entry', memoryId);
    const updated: OsmMemoryEntry = {
      ...existing,
      helpfulCount: input.rating === 'helpful' ? existing.helpfulCount + 1 : existing.helpfulCount,
      unhelpfulCount: input.rating === 'unhelpful' ? existing.unhelpfulCount + 1 : existing.unhelpfulCount,
      updatedAt: nowIso(),
    };
    return col.update(memoryId, updated);
  }

  async recordAnswerFeedback(input: OsmFeedbackInput): Promise<OsmMemoryEntry | null> {
    if (!input.question?.trim() || !input.answer?.trim()) return null;
    const col = this.database.collection<OsmMemoryEntry>('osm-memory');
    const all = await col.list();
    const qLower = input.question.trim().toLowerCase();
    const existing = all.find((item) => item.question.trim().toLowerCase() === qLower);
    if (existing) {
      return this.recordFeedback(existing.id, input);
    }
    if (input.rating === 'helpful') {
      return this.teach({ question: input.question, answer: input.answer }, 'feedback');
    }
    return null;
  }

  /* ----------------------------- live system read ---------------------------- */

  private async readSnapshot(): Promise<SystemSnapshot> {
    const [projects, repositories, requirements, testPlans, testCases, testRuns, defects, environments, jobs, activity] =
      await Promise.all([
        this.database.collection<Project>('projects').list().catch(() => []),
        this.database.collection<Repository>('repositories').list().catch(() => []),
        this.database.collection<Requirement>('requirements').list().catch(() => []),
        this.database.collection<TestPlan>('test-plans').list().catch(() => []),
        this.database.collection<TestCase>('test-cases').list().catch(() => []),
        this.database.collection<TestRun>('test-runs').list().catch(() => []),
        this.database.collection<Defect>('defects').list().catch(() => []),
        this.database.collection<Environment>('environments').list().catch(() => []),
        this.database.collection<AutomationJob>('jobs').list().catch(() => []),
        this.database.collection<ActivityEvent>('activity').list().catch(() => []),
      ]);
    return {
      projects,
      repositories,
      requirements,
      testPlans,
      testCases,
      testRuns,
      defects,
      environments,
      jobs,
      activity: activity.sort(byNewest((a) => a.timestamp)).slice(0, 15),
    };
  }

  /* -------------------------------- inference -------------------------------- */

  async answer(question: string): Promise<OsmAnswerResult> {
    const trimmed = question.trim();
    const queryLower = trimmed.toLowerCase();
    const queryTokens = uniqueTokens(trimmed);

    const [memoryItems, snap] = await Promise.all([this.listMemory(), this.readSnapshot()]);

    // 1) Rank learned OSM 1.0 memories (weighted by user feedback)
    const rankedMemories = memoryItems
      .map((entry) => {
        const baseScore = scoreMatch(queryTokens, queryLower, `${entry.question} ${entry.answer}`, entry.keywords);
        const feedbackBoost = Math.max(-0.35, Math.min(0.45, (entry.helpfulCount - entry.unhelpfulCount) * 0.12));
        return { entry, score: baseScore + (baseScore > 0.15 ? feedbackBoost : 0), baseScore };
      })
      .filter((item) => item.baseScore >= 0.25 && item.score >= 0.2)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);

    const sections: string[] = [];
    const matchedMemoryIds: string[] = [];

    if (rankedMemories.length > 0 && rankedMemories[0]!.score >= 0.45) {
      const top = rankedMemories[0]!.entry;
      matchedMemoryIds.push(top.id);
      sections.push(`**Learned Answer (OSM 1.0 Memory)**\n${top.answer}`);
      if (rankedMemories.length > 1) {
        const related = rankedMemories.slice(1).map((m) => {
          matchedMemoryIds.push(m.entry.id);
          return `- **${m.entry.question}**: ${m.entry.answer.slice(0, 220)}`;
        });
        sections.push(`**Related Learned Notes**\n${related.join('\n')}`);
      }
      // Increment local use counter
      void this.bumpUseCount(matchedMemoryIds);
    }

    // 2) Live system knowledge matched to user query intent
    const intentAll = /\b(overview|summary|status|system|workspace|dashboard|everything|stats|count|how many)\b/.test(queryLower);
    const lines: string[] = [];

    if (intentAll || /\b(project|workspace)\b/.test(queryLower)) {
      const names = snap.projects.slice(0, 8).map((p) => `\`${p.name}\` (${p.status})`).join(', ');
      lines.push(`- **Projects:** ${snap.projects.length}${names ? ` — ${names}` : ''}`);
    }
    if (intentAll || /\b(repo|repository|repositories|git|github|branch|sync)\b/.test(queryLower)) {
      const mapped = snap.repositories.filter((r) => Boolean(r.local)).length;
      const names = snap.repositories.slice(0, 8).map((r) => `\`${r.name}\``).join(', ');
      lines.push(`- **Repositories:** ${snap.repositories.length} (${mapped} mapped locally)${names ? ` — ${names}` : ''}`);
    }
    if (intentAll || /\b(defect|bug|issue|failure|broken|error|open)\b/.test(queryLower)) {
      const openDefects = snap.defects.filter((d) => !['closed', 'resolved', 'verified'].includes(String(d.status).toLowerCase()));
      const top = openDefects.slice(0, 6).map((d) => `\`${d.title}\` (${d.severity ?? 'medium'}, ${d.status})`).join('; ');
      lines.push(`- **Defects:** ${snap.defects.length} total, ${openDefects.length} open${top ? ` — ${top}` : ''}`);
    }
    if (intentAll || /\b(test|qa|plan|case|run|requirement|req)\b/.test(queryLower)) {
      lines.push(
        `- **QA:** ${snap.requirements.length} requirements, ${snap.testPlans.length} test plans, ${snap.testCases.length} test cases, ${snap.testRuns.length} test runs`,
      );
    }
    if (intentAll || /\b(env|environment|monitor|uptime|ssl|health|url|down)\b/.test(queryLower)) {
      const envList = snap.environments.slice(0, 6).map((e) => `\`${e.name}\` (${e.status})`).join(', ');
      lines.push(`- **Environments:** ${snap.environments.length}${envList ? ` — ${envList}` : ''}`);
    }
    if (intentAll || /\b(job|automation|run|queue|playwright|pytest)\b/.test(queryLower)) {
      const running = snap.jobs.filter((j) => j.status === 'running' || j.status === 'queued').length;
      lines.push(`- **Automation Jobs:** ${snap.jobs.length} total (${running} queued/running)`);
    }
    if (intentAll || /\b(activity|recent|latest|history|log|changed|today)\b/.test(queryLower)) {
      const recent = snap.activity.slice(0, 5).map((a) => `  - ${a.summary} (${new Date(a.timestamp).toLocaleString()})`);
      if (recent.length > 0) lines.push(`- **Recent Activity:**\n${recent.join('\n')}`);
    }

    // 3) Direct entity search across projects, repos, defects, test cases, environments
    if (queryTokens.length > 0) {
      const entityHits: string[] = [];
      for (const p of snap.projects) {
        if (scoreMatch(queryTokens, queryLower, `${p.name} ${p.description ?? ''}`, []) >= 0.45) {
          entityHits.push(`- Project **${p.name}** (status: ${p.status})`);
        }
      }
      for (const r of snap.repositories) {
        if (scoreMatch(queryTokens, queryLower, `${r.name} ${r.description ?? ''}`, []) >= 0.45) {
          entityHits.push(`- Repository **${r.name}** (origin: ${r.origin})`);
        }
      }
      for (const d of snap.defects) {
        if (scoreMatch(queryTokens, queryLower, `${d.title} ${d.description ?? ''}`, []) >= 0.4) {
          entityHits.push(`- Defect **${d.title}** (severity: ${d.severity}, status: ${d.status})`);
        }
      }
      for (const tc of snap.testCases) {
        if (scoreMatch(queryTokens, queryLower, `${tc.title} ${tc.description ?? ''}`, []) >= 0.45) {
          entityHits.push(`- Test Case **${tc.title}** (priority: ${tc.priority}, type: ${tc.type})`);
        }
      }
      if (entityHits.length > 0) {
        sections.push(`**Matching System Records**\n${entityHits.slice(0, 8).join('\n')}`);
      }
    }

    if (lines.length > 0) {
      sections.push(`**Live System Snapshot**\n${lines.join('\n')}`);
    }

    // 4) Built-in OSM 1.0 self-description & fallback
    if (sections.length === 0) {
      if (/\b(who are you|what are you|osm|model|how do you learn|improve)\b/.test(queryLower)) {
        sections.push(
          [
            '**I am OSM 1.0**, your local self-improving system model built into OSMIUM.',
            `- **Memory entries learned:** ${memoryItems.length}`,
            '- **Runs 100% locally** — no API key, no GPU, and no data leaves your device.',
            '- **How I improve:** Give 👍/👎 feedback on answers or use **Teach OSM 1.0** below to add project facts, fixes, and runbooks. Every update is auto-saved in your local JSON database.',
          ].join('\n'),
        );
      } else {
        sections.push(
          [
            `I checked your local OSMIUM workspace (${snap.projects.length} projects, ${snap.repositories.length} repos, ${snap.defects.length} defects, ${snap.testCases.length} test cases, ${memoryItems.length} learned memories) and didn't find a strong match yet for *"${trimmed.slice(0, 120)}"*.`,
            '',
            'You can **teach me this answer** using the **Teach OSM 1.0** form on this page — I will remember it locally and improve immediately for future questions.',
          ].join('\n'),
        );
      }
    }

    return {
      answer: sections.join('\n\n'),
      matchedMemoryIds,
      model: OSM_MODEL_ID,
    };
  }

  private async bumpUseCount(ids: string[]): Promise<void> {
    const col = this.database.collection<OsmMemoryEntry>('osm-memory');
    for (const id of ids) {
      try {
        const current = await col.get(id);
        if (!current) continue;
        await col.update(id, { ...current, useCount: current.useCount + 1, updatedAt: nowIso() });
      } catch {
        // Best effort telemetry update; never fail chat response.
      }
    }
  }
}
