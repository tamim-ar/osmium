import type { ZodType } from 'zod';

export type CollectionKind = 'records' | 'document';

/** One step of a schema migration. `up` receives the previous data and returns the next shape. */
export interface Migration {
  from: number;
  to: number;
  description: string;
  up: (data: unknown) => unknown;
}

/** Declarative description of a stored JSON collection. */
export interface CollectionDefinition<T = unknown> {
  /** Logical name; also the JSON file base name (`<name>.json`). */
  name: string;
  kind: CollectionKind;
  /** Zod schema validating the full `data` payload (array for records, object for documents). */
  schema: ZodType<T>;
  /** Current schema version of the data. Bump together with a new migration. */
  schemaVersion: number;
  migrations?: Migration[];
  /** Top-level record fields to index in memory for fast `findBy` lookups. */
  indexes?: string[];
  /** Factory producing a valid empty value. Must return a fresh object each call. */
  defaultValue: () => T;
  description?: string;
}

export interface BackupPolicy {
  /** Maximum backups kept per collection (oldest are pruned). */
  maxBackupsPerCollection: number;
  /** Minimum interval between routine (non-forced) backups of one collection. */
  minIntervalMs: number;
  backupOnMigration: boolean;
  backupOnRestore: boolean;
  backupOnImport: boolean;
  /** Backups before full collection replacement (replaceAll/import/restore). */
  backupOnDestructiveReplace: boolean;
}

export interface DbLogger {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export type DatabaseEventType =
  | 'initialized'
  | 'recovered_from_backup'
  | 'corruption_reset'
  | 'quarantined'
  | 'migrated'
  | 'backup_created'
  | 'restored_backup'
  | 'journal_recovered'
  | 'imported'
  | 'warning';

export interface DatabaseEvent {
  id: string;
  type: DatabaseEventType;
  at: string;
  severity: 'info' | 'warn' | 'error';
  message: string;
  collection?: string;
  details?: Record<string, unknown>;
}

export interface DatabaseOptions {
  /** Directory holding `<collection>.json` files. */
  dataDir: string;
  /** Directory holding per-collection backup sub-folders. Defaults to `<dataDir>/../backups/database`. */
  backupDir?: string;
  collections: CollectionDefinition<any>[];
  backupPolicy?: Partial<BackupPolicy>;
  /** Max wait for a cross-process file lock before failing. */
  lockTimeoutMs?: number;
  /** A lock without heartbeat activity for this long is considered abandoned. */
  lockStaleMs?: number;
  logger?: DbLogger;
  clock?: () => Date;
  onEvent?: (event: DatabaseEvent) => void;
  appVersion?: string;
}

export interface BackupInfo {
  /** `<collection>/<fileName>` */
  id: string;
  collection: string;
  fileName: string;
  reason: string;
  createdAt: string;
  sizeBytes: number;
}

export type CollectionIntegrity = 'ok' | 'missing' | 'corrupt' | 'outdated' | 'error';

export interface CollectionDiagnostics {
  name: string;
  kind: CollectionKind;
  description?: string;
  file: string;
  exists: boolean;
  sizeBytes: number;
  records: number | null;
  expectedSchemaVersion: number;
  diskSchemaVersion: number | null;
  integrity: CollectionIntegrity;
  issues: string[];
  backupCount: number;
  latestBackupAt: string | null;
  indexedFields: string[];
}

export interface DatabaseDiagnostics {
  dataDir: string;
  backupDir: string;
  journalPending: boolean;
  strayLockFiles: string[];
  strayTempFiles: string[];
  ok: boolean;
  totalSizeBytes: number;
  checkedAt: string;
  backupPolicy: BackupPolicy;
  collections: CollectionDiagnostics[];
  recentEvents: DatabaseEvent[];
  recoveryIncidents: number;
  environment: { pid: number; node: string; platform: string };
}

export interface IntegrityIssue {
  code: string;
  severity: 'error' | 'warning';
  message: string;
}

export interface IntegrityCollectionReport {
  name: string;
  ok: boolean;
  present: boolean;
  issues: IntegrityIssue[];
  diskSchemaVersion: number | null;
  expectedSchemaVersion: number;
}

export interface IntegrityReport {
  ok: boolean;
  checkedAt: string;
  issues: IntegrityIssue[];
  collections: IntegrityCollectionReport[];
}

export interface BackupBundleCollection {
  schemaVersion: number;
  updatedAt: string;
  checksum: string;
  data: unknown;
}

export interface BackupBundle {
  format: 'osmium-backup-bundle';
  bundleVersion: 1;
  exportedAt: string;
  app: { name: string; version: string };
  collections: Record<string, BackupBundleCollection>;
}

export interface ImportCollectionReport {
  name: string;
  present: boolean;
  status: 'ok' | 'migrated' | 'missing' | 'invalid';
  records: number | null;
  issues: string[];
}

export interface ImportReport {
  dryRun: boolean;
  ok: boolean;
  applied: boolean;
  bundleExportedAt: string | null;
  collections: ImportCollectionReport[];
  errors: string[];
  ignoredCollections: string[];
}

export interface BackupRestoreResult {
  backupId: string;
  collection: string;
  records: number | null;
  restoredAt: string;
}

export interface InitReport {
  ok: boolean;
  dataDir: string;
  journalRecovered: boolean;
  events: DatabaseEvent[];
}
