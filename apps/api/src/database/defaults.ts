import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { CollectionDefinition } from '@osmium/json-database';
import { resolveDefaultRepositoriesDir, resolveEngineUrl } from '@osmium/config';
import {
  ActivitySchema,
  ApiCollectionSchema,
  ApiHistoryEntrySchema,
  AttachmentMetaSchema,
  AutomationJobSchema,
  ConversationSchema,
  CountersSchema,
  DefectSchema,
  DeviceSchema,
  EMBEDDED_MODEL_FALLBACKS,
  EnvironmentSchema,
  IntegrationsDocSchema,
  MonitorCheckSchema,
  NotificationSchema,
  OsmMemoryEntrySchema,
  ProjectSchema,
  RequirementSchema,
  RepositorySchema,
  SettingsSchema,
  SyncRecordSchema,
  TestCaseSchema,
  TestPlanSchema,
  TestRunSchema,
  TestSuiteSchema,
  type Settings,
} from '@osmium/types';

/** Glob patterns excluded from AI context by default (secrets, dependencies, build output). */
export const DEFAULT_AI_CONTEXT_EXCLUSIONS = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'id_rsa',
  'id_ed25519',
  '.git/**',
  'node_modules/**',
  'dist/**',
  'build/**',
  '.next/**',
  'out/**',
  'coverage/**',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  '*.min.js',
  '*.map',
];

export function createDefaultSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  return {
    workspaceName: 'My Workspace',
    theme: 'dark',
    ai: {
      defaultModel: EMBEDDED_MODEL_FALLBACKS[0] as string,
      models: [...EMBEDDED_MODEL_FALLBACKS],
      temperature: 0.2,
      maxTokens: 2048,
      contextExclusions: [...DEFAULT_AI_CONTEXT_EXCLUSIONS],
      redactionEnabled: true,
    },
    github: { clientId: '' },
    repositories: { defaultRoot: resolveDefaultRepositoriesDir(env) },
    engine: { url: resolveEngineUrl(env), requestTimeoutMs: 15000 },
    database: { backupRetention: 10, minBackupIntervalMs: 60_000 },
    monitoring: { schedulerEnabled: true, tickSeconds: 30, retentionChecksPerEnvironment: 500 },
    automation: { maxConcurrentJobs: 2, defaultTimeoutSeconds: 120, allowLocalProcessFallback: true },
    security: { pairingSalt: randomBytes(24).toString('hex'), auditRetention: 2000 },
    onboarding: { completed: false, dismissedHints: [] },
    updatedAt: new Date().toISOString(),
  };
}

function records<T extends z.ZodType>(name: string, schema: T, description: string, indexes: string[] = []): CollectionDefinition<z.infer<T>[]> {
  return {
    name,
    kind: 'records',
    schema: z.array(schema),
    schemaVersion: 1,
    indexes,
    defaultValue: () => [] as z.infer<T>[],
    description,
  };
}

/** Every persisted collection, in a stable order. */
export function buildCollections(env: NodeJS.ProcessEnv = process.env): CollectionDefinition<any>[] {
  return [
    {
      name: 'settings',
      kind: 'document',
      schema: SettingsSchema,
      schemaVersion: 1,
      defaultValue: () => createDefaultSettings(env),
      description: 'Workspace settings (AI, GitHub, engine, database, monitoring, automation, onboarding).',
    },
    {
      name: 'integrations',
      kind: 'document',
      schema: IntegrationsDocSchema,
      schemaVersion: 1,
      defaultValue: () => ({ github: null, updatedAt: new Date().toISOString() }),
      description: 'Non-secret integration metadata (connected GitHub account).',
    },
    {
      name: 'counters',
      kind: 'document',
      schema: CountersSchema,
      schemaVersion: 1,
      defaultValue: () => ({}),
      description: 'Monotonic counters used for human-readable entity codes (REQ-0001, TC-0001, …).',
    },
    records('projects', ProjectSchema, 'Projects and workspaces.', ['status', 'category']),
    records('repositories', RepositorySchema, 'Repositories (GitHub imports and local mappings).', ['projectId', 'origin']),
    records('devices', DeviceSchema, 'Paired desktop devices (hashes only; never tokens).', ['status']),
    records('requirements', RequirementSchema, 'QA requirements.', ['projectId', 'status']),
    records('test-plans', TestPlanSchema, 'Test plans per project/release.', ['projectId', 'status']),
    records('test-suites', TestSuiteSchema, 'Reusable test suites with revision history.', ['projectId']),
    records('test-cases', TestCaseSchema, 'Test case library.', ['projectId', 'priority', 'type']),
    records('test-runs', TestRunSchema, 'Test run executions with per-test results.', ['projectId', 'planId', 'status']),
    records('defects', DefectSchema, 'Defect tracker with workflow history.', ['projectId', 'status', 'severity', 'testCaseId']),
    records('environments', EnvironmentSchema, 'Environments and health-check targets.', ['projectId', 'status']),
    records('monitor-checks', MonitorCheckSchema, 'Historical uptime/SSL check results from the Python engine.', ['environmentId']),
    records('notifications', NotificationSchema, 'In-app notifications.', ['read', 'type']),
    records('conversations', ConversationSchema, 'AI conversations with context metadata.', ['archived']),
    records('osm-memory', OsmMemoryEntrySchema, 'OSM 1.0 local self-improving knowledge base (learned Q&A, fixes, feedback weights).', ['source']),
    records('activity', ActivitySchema, 'Audit trail of user and system actions.', ['projectId', 'entityType']),
    records('attachments', AttachmentMetaSchema, 'Uploaded files (screenshots, logs, reports) stored under <dataDir>/attachments.', []),
    records('jobs', AutomationJobSchema, 'Automation jobs executed by the Python engine.', ['status', 'kind', 'projectId']),
    records('api-collections', ApiCollectionSchema, 'Saved API request collections. Secrets are stored by reference only.', []),
    records('api-history', ApiHistoryEntrySchema, 'API request execution history (redacted).', ['collectionId']),
    records('sync-history', SyncRecordSchema, 'Git sync audit log.', ['repositoryId']),
  ];
}
