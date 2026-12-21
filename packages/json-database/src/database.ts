import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  atomicWriteFile,
  listDirSafe,
  pathExists,
  randomToken,
  readTextIfExists,
  renameWithRetry,
  safeUnlink,
  sha256Hex,
  statIfExists,
  writeTempFile,
} from './atomic';
import { assertCollectionName, BackupManager, compactTimestamp, createChecksumTag, DEFAULT_BACKUP_POLICY } from './backup';
import { DocumentStore, RecordCollection } from './collections';
import { DatabaseError } from './errors';
import { acquireFileLock, AsyncMutex } from './lock';
import { sleep } from './sleep';
import type {
  BackupBundle,
  BackupBundleCollection,
  BackupInfo,
  BackupPolicy,
  BackupRestoreResult,
  CollectionDefinition,
  CollectionDiagnostics,
  DatabaseDiagnostics,
  DatabaseEvent,
  DatabaseEventType,
  DatabaseOptions,
  ImportCollectionReport,
  ImportReport,
  InitReport,
  IntegrityCollectionReport,
  IntegrityIssue,
  IntegrityReport,
  Migration,
} from './types';

/* -------------------------------------------------------------------------- */
/*                                  Schemas                                   */
/* -------------------------------------------------------------------------- */

const CHECKSUM_PATTERN = /^sha256:[a-f0-9]{64}$/;

const EnvelopeSchema = z.object({
  format: z.literal('osmium-json-db'),
  schemaVersion: z.number().int().min(1),
  updatedAt: z.string().min(1),
  checksum: z.string().regex(CHECKSUM_PATTERN),
  data: z.unknown(),
});

type Envelope = z.infer<typeof EnvelopeSchema>;

const JournalEntrySchema = z.object({
  collection: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  newSha256: z.string().regex(/^[a-f0-9]{64}$/),
  previousExists: z.boolean(),
  previousContent: z.string().nullable(),
});

const JournalSchema = z.object({
  format: z.literal('osmium-json-db-journal'),
  txId: z.string().min(1),
  startedAt: z.string().min(1),
  entries: z.array(JournalEntrySchema).min(1),
});

type Journal = z.infer<typeof JournalSchema>;

const BundleCollectionSchema = z.object({
  schemaVersion: z.number().int().min(1),
  updatedAt: z.string().min(1),
  checksum: z.string().min(1),
  data: z.unknown(),
});

const BundleSchema = z.object({
  format: z.literal('osmium-backup-bundle'),
  bundleVersion: z.literal(1),
  exportedAt: z.string().min(1),
  app: z.object({ name: z.string(), version: z.string() }),
  collections: z.record(z.string(), BundleCollectionSchema),
});

/* -------------------------------------------------------------------------- */
/*                              Transactions                                  */
/* -------------------------------------------------------------------------- */

type AnyDef = CollectionDefinition<any>;

/** Unit-of-work passed to `db.transaction`. Drafts are committed atomically on return. */
export class DbTransaction {
  private active = true;

  constructor(
    private readonly defs: Map<string, AnyDef>,
    readonly drafts: Map<string, unknown>,
    private readonly dirtySet: Set<string>,
  ) {}

  private assertActive(): void {
    if (!this.active) throw new DatabaseError('DATABASE_TX_INACTIVE', 'This transaction has already finished.');
  }

  /** @internal */
  markDirty(name: string): void {
    this.dirtySet.add(name);
  }

  /** @internal */
  dirtyNames(): string[] {
    return [...this.dirtySet];
  }

  /** Access a record-array collection draft. Any access marks the collection dirty. */
  collection<T extends { id: string }>(name: string): TxCollection<T> {
    this.assertActive();
    const def = this.defs.get(name);
    if (!def) throw new DatabaseError('DATABASE_NOT_FOUND', `Collection '${name}' is not registered.`, { collection: name });
    if (def.kind !== 'records') throw new DatabaseError('DATABASE_CONFLICT', `Collection '${name}' is a document collection; use tx.document().`, { collection: name });
    return new TxCollection<T>(name, this.drafts.get(name) as T[], () => this.markDirty(name), () => this.assertActive());
  }

  /** Access a singleton document draft. Only `set` marks the collection dirty. */
  document<T>(name: string): TxDocument<T> {
    this.assertActive();
    const def = this.defs.get(name);
    if (!def) throw new DatabaseError('DATABASE_NOT_FOUND', `Collection '${name}' is not registered.`, { collection: name });
    if (def.kind !== 'document') throw new DatabaseError('DATABASE_CONFLICT', `Collection '${name}' is a records collection; use tx.collection().`, { collection: name });
    return new TxDocument<T>(
      () => {
        this.assertActive();
        return this.drafts.get(name) as T;
      },
      (value) => {
        this.assertActive();
        this.drafts.set(name, value);
        this.markDirty(name);
      },
    );
  }

  /** @internal */
  close(): void {
    this.active = false;
  }
}

/** Draft view of a record collection inside a transaction. */
export class TxCollection<T extends { id: string }> {
  constructor(
    readonly name: string,
    private readonly records: T[],
    private readonly touch: () => void,
    private readonly assertActive: () => void,
  ) {
    this.assertActive();
    this.ensureArray();
  }

  private ensureArray(): void {
    if (!Array.isArray(this.records)) throw new DatabaseError('DATABASE_CONFLICT', `Collection '${this.name}' does not hold an array.`, { collection: this.name });
  }

  /** Mutable draft array. Calling this marks the collection dirty. */
  getAll(): T[] {
    this.assertActive();
    this.touch();
    return this.records;
  }

  setAll(next: T[]): void {
    this.assertActive();
    if (!Array.isArray(next)) throw new DatabaseError('DATABASE_VALIDATION_FAILED', 'setAll expects an array.', { collection: this.name });
    this.records.length = 0;
    this.records.push(...next);
    this.touch();
  }

  get(id: string): T | undefined {
    this.assertActive();
    this.touch();
    return this.records.find((record) => record.id === id);
  }

  has(id: string): boolean {
    this.assertActive();
    this.touch();
    return this.records.some((record) => record.id === id);
  }

  insert(record: T): T {
    this.assertActive();
    this.touch();
    if (this.records.some((existing) => existing.id === record.id)) {
      throw new DatabaseError('DATABASE_CONFLICT', `Record '${record.id}' already exists in '${this.name}'.`, { collection: this.name });
    }
    this.records.push(record);
    return record;
  }

  upsert(record: T): T {
    this.assertActive();
    this.touch();
    const index = this.records.findIndex((existing) => existing.id === record.id);
    if (index >= 0) this.records[index] = record;
    else this.records.push(record);
    return record;
  }

  update(id: string, updater: Partial<T> | ((current: T) => T)): T {
    this.assertActive();
    this.touch();
    const index = this.records.findIndex((existing) => existing.id === id);
    if (index < 0) throw new DatabaseError('DATABASE_NOT_FOUND', `Record '${id}' was not found in '${this.name}'.`, { collection: this.name });
    const current = this.records[index] as T;
    const next = typeof updater === 'function' ? updater(structuredClone(current)) : ({ ...current, ...updater } as T);
    this.records[index] = next;
    return next;
  }

  remove(id: string): boolean {
    this.assertActive();
    this.touch();
    const index = this.records.findIndex((existing) => existing.id === id);
    if (index < 0) return false;
    this.records.splice(index, 1);
    return true;
  }
}

/** Draft view of a singleton document inside a transaction. */
export class TxDocument<T> {
  constructor(
    private readonly read: () => T,
    private readonly write: (value: T) => void,
  ) {}

  get(): T {
    return structuredClone(this.read());
  }

  set(next: T | ((current: T) => T)): void {
    const value = typeof next === 'function' ? (next as (current: T) => T)(structuredClone(this.read())) : next;
    this.write(value);
  }
}

/* -------------------------------------------------------------------------- */
/*                               Internals                                    */
/* -------------------------------------------------------------------------- */

interface CacheEntry {
  data: unknown;
  mtimeMs: number;
  size: number;
}

interface IndexEntry {
  dataRef: unknown;
  maps: Map<string, Map<string, unknown[]>>;
}

interface PreparedWrite {
  name: string;
  def: AnyDef;
  data: unknown;
  content: string;
  newSha: string;
  previousContent: string | null;
  tempPath?: string;
}

interface TransactionOptions {
  reason?: string;
  forceBackup?: boolean;
}

interface LoadOptions {
  reason: string;
}

const FORCED_BACKUP_REASONS = new Set(['manual', 'migration', 'restore', 'import', 'destructive']);

const MAX_EVENTS = 200;

function formatIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 6)
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
}

function indexKey(value: unknown): string | null {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean' || type === 'undefined') return `${type}:${String(value)}`;
  return null;
}

function parseJsonSafely(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/* -------------------------------------------------------------------------- */
/*                             OsmiumDatabase                                 */
/* -------------------------------------------------------------------------- */

/**
 * Local-first JSON document/record database.
 *
 * Guarantees:
 * - Atomic file replacement (temp file + fsync + rename).
 * - Serialized writes (in-process FIFO mutex + cross-process lock file).
 * - Zod validation on every read and write.
 * - Envelope checksums for integrity verification.
 * - Versioned schema migrations.
 * - Journaled multi-collection transactions with crash rollback.
 * - Automatic per-collection backups with retention + manual backup/restore.
 * - Corruption quarantine and automatic recovery from the latest valid backup.
 */
export class OsmiumDatabase {
  readonly dataDir: string;
  readonly backupDir: string;
  readonly policy: BackupPolicy;

  private readonly defs = new Map<string, AnyDef>();
  private readonly mutexes = new Map<string, AsyncMutex>();
  private readonly cache = new Map<string, CacheEntry>();
  private readonly indexes = new Map<string, IndexEntry>();
  private readonly backups: BackupManager;
  private readonly journalPath: string;
  private readonly corruptDir: string;
  private readonly lockTimeoutMs: number;
  private readonly lockStaleMs: number;
  private readonly clock: () => Date;
  private readonly logger: Required<Pick<NonNullable<DatabaseOptions['logger']>, 'debug' | 'info' | 'warn' | 'error'>>;
  private readonly onEvent?: (event: DatabaseEvent) => void;
  private readonly appVersion: string;
  private readonly eventLog: DatabaseEvent[] = [];
  private incidents = 0;
  private initialized = false;

  constructor(options: DatabaseOptions) {
    if (!options.dataDir) throw new DatabaseError('DATABASE_IO_ERROR', 'dataDir is required.');
    this.dataDir = path.resolve(options.dataDir);
    this.backupDir = path.resolve(options.backupDir ?? path.join(this.dataDir, '..', 'backups', 'database'));
    this.policy = { ...DEFAULT_BACKUP_POLICY, ...options.backupPolicy };
    this.journalPath = path.join(this.dataDir, '.journal.json');
    this.corruptDir = path.join(this.dataDir, '.corrupt');
    this.lockTimeoutMs = options.lockTimeoutMs ?? 15_000;
    this.lockStaleMs = options.lockStaleMs ?? 60_000;
    this.clock = options.clock ?? (() => new Date());
    this.onEvent = options.onEvent;
    this.appVersion = options.appVersion ?? '0.1.0';
    const silent = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
    this.logger = {
      debug: options.logger?.debug?.bind(options.logger) ?? silent.debug,
      info: options.logger?.info?.bind(options.logger) ?? silent.info,
      warn: options.logger?.warn?.bind(options.logger) ?? silent.warn,
      error: options.logger?.error?.bind(options.logger) ?? silent.error,
    };
    this.backups = new BackupManager(this.backupDir, this.policy, this.clock);
    this.registerCollections(options.collections);
  }

  /* ------------------------------ Registration ----------------------------- */

  private registerCollections(collections: AnyDef[]): void {
    for (const def of collections) {
      assertCollectionName(def.name);
      if (this.defs.has(def.name)) throw new DatabaseError('DATABASE_CONFLICT', `Duplicate collection definition '${def.name}'.`);
      if (!Number.isInteger(def.schemaVersion) || def.schemaVersion < 1) {
        throw new DatabaseError('DATABASE_CONFLICT', `Collection '${def.name}' must have a positive integer schemaVersion.`);
      }
      const migrations = def.migrations ?? [];
      const seenFrom = new Set<number>();
      for (const migration of migrations) {
        if (!Number.isInteger(migration.from) || !Number.isInteger(migration.to) || migration.from < 1 || migration.to <= migration.from || migration.to > def.schemaVersion) {
          throw new DatabaseError('DATABASE_MIGRATION_FAILED', `Invalid migration ${migration.from}->${migration.to} on '${def.name}'.`);
        }
        if (seenFrom.has(migration.from)) throw new DatabaseError('DATABASE_MIGRATION_FAILED', `Duplicate migration from v${migration.from} on '${def.name}'.`);
        seenFrom.add(migration.from);
      }
      for (const field of def.indexes ?? []) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) throw new DatabaseError('DATABASE_CONFLICT', `Invalid index field '${field}' on '${def.name}'.`);
      }
      this.defs.set(def.name, def);
      this.mutexes.set(def.name, new AsyncMutex());
    }
  }

  private getDef(name: string): AnyDef {
    const def = this.defs.get(name);
    if (!def) throw new DatabaseError('DATABASE_NOT_FOUND', `Collection '${name}' is not registered.`, { collection: name });
    return def;
  }

  private filePath(name: string): string {
    assertCollectionName(name);
    return path.join(this.dataDir, `${name}.json`);
  }

  private lockPath(name: string): string {
    return path.join(this.dataDir, `${name}.lock`);
  }

  private tempPath(name: string, txId: string): string {
    return path.join(this.dataDir, `${name}.${txId}.tmp`);
  }

  /* --------------------------------- Events -------------------------------- */

  get events(): DatabaseEvent[] {
    return [...this.eventLog];
  }

  get recoveryIncidents(): number {
    return this.incidents;
  }

  private pushEvent(type: DatabaseEventType, message: string, options: { collection?: string; severity?: 'info' | 'warn' | 'error'; details?: Record<string, unknown> } = {}): DatabaseEvent {
    const event: DatabaseEvent = {
      id: randomToken(8),
      type,
      at: this.clock().toISOString(),
      severity: options.severity ?? 'info',
      message,
      collection: options.collection,
      details: options.details,
    };
    this.eventLog.push(event);
    if (this.eventLog.length > MAX_EVENTS) this.eventLog.splice(0, this.eventLog.length - MAX_EVENTS);
    if (event.severity === 'error') this.logger.error(message, { collection: event.collection, ...event.details });
    else if (event.severity === 'warn') this.logger.warn(message, { collection: event.collection, ...event.details });
    else this.logger.info(message, { collection: event.collection, ...event.details });
    try {
      this.onEvent?.(event);
    } catch {
      /* listener errors must never break storage operations */
    }
    return event;
  }

  /* ------------------------------ Serialization ---------------------------- */

  private serialize(def: AnyDef, data: unknown): string {
    const envelope: Envelope = {
      format: 'osmium-json-db',
      schemaVersion: def.schemaVersion,
      updatedAt: this.clock().toISOString(),
      checksum: createChecksumTag(data),
      data,
    };
    return `${JSON.stringify(envelope, null, 2)}\n`;
  }

  private validate(def: AnyDef, data: unknown): unknown {
    const parsed = def.schema.safeParse(data);
    if (!parsed.success) {
      throw new DatabaseError('DATABASE_VALIDATION_FAILED', `Validation failed for collection '${def.name}': ${formatIssues(parsed.error)}`, {
        collection: def.name,
        details: parsed.error.issues,
      });
    }
    return parsed.data;
  }

  private parseEnvelope(text: string): { ok: true; envelope: Envelope } | { ok: false; problem: string } {
    const json = parseJsonSafely(text);
    if (!json.ok) return { ok: false, problem: `Invalid JSON: ${json.error}` };
    const parsed = EnvelopeSchema.safeParse(json.value);
    if (!parsed.success) return { ok: false, problem: `Invalid envelope: ${formatIssues(parsed.error)}` };
    return { ok: true, envelope: parsed.data };
  }

  private applyMigrations(def: AnyDef, fromVersion: number, data: unknown): unknown {
    const migrations: Migration[] = [...(def.migrations ?? [])];
    let version = fromVersion;
    let value = data;
    let guard = 0;
    while (version < def.schemaVersion) {
      guard += 1;
      if (guard > 100) throw new DatabaseError('DATABASE_MIGRATION_FAILED', `Migration loop detected on '${def.name}'.`, { collection: def.name });
      const step = migrations.find((migration) => migration.from === version);
      if (!step) {
        throw new DatabaseError('DATABASE_MIGRATION_FAILED', `No migration registered for '${def.name}' from schema v${version} to v${def.schemaVersion}.`, {
          collection: def.name,
          details: { from: version, to: def.schemaVersion },
        });
      }
      try {
        value = step.up(value);
      } catch (error) {
        throw new DatabaseError('DATABASE_MIGRATION_FAILED', `Migration ${step.from}->${step.to} failed on '${def.name}': ${(error as Error).message}`, {
          collection: def.name,
          cause: error,
        });
      }
      version = step.to;
    }
    return value;
  }

  /* --------------------------------- Locks --------------------------------- */

  private async withLocks<T>(names: string[], fn: () => Promise<T>): Promise<T> {
    const unique = [...new Set(names)].sort();
    const releases: Array<() => Promise<void> | void> = [];
    try {
      for (const name of unique) {
        this.getDef(name);
        const release = await (this.mutexes.get(name) as AsyncMutex).acquire();
        releases.push(release);
      }
      for (const name of unique) {
        const handle = await acquireFileLock(this.lockPath(name), { timeoutMs: this.lockTimeoutMs, staleMs: this.lockStaleMs });
        releases.push(() => handle.release());
      }
      return await fn();
    } finally {
      for (const release of releases.reverse()) {
        try {
          await release();
        } catch {
          /* release best-effort */
        }
      }
    }
  }

  /* -------------------------------- Lifecycle ------------------------------ */

  /** Prepare the storage directory, recover interrupted transactions and load/migrate all collections. */
  async init(): Promise<InitReport> {
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.mkdir(this.backupDir, { recursive: true });
    await fs.mkdir(this.corruptDir, { recursive: true });

    const journalRecovered = await this.recoverJournal();

    for (const def of this.defs.values()) {
      try {
        await this.withLocks([def.name], async () => {
          await this.ensureLoaded(def, { reason: 'startup' });
        });
      } catch (error) {
        // A collection may be unreadable (e.g. written by a newer app version). Keep starting;
        // diagnostics surface the problem and other collections stay usable.
        this.pushEvent('warning', `Collection '${def.name}' could not be loaded during startup: ${(error as Error).message}`, {
          collection: def.name,
          severity: 'error',
          details: { code: (error as DatabaseError).code },
        });
      }
    }

    this.initialized = true;
    this.pushEvent('initialized', `Database ready at ${this.dataDir} (${this.defs.size} collections).`, { severity: 'info' });
    return { ok: true, dataDir: this.dataDir, journalRecovered, events: [...this.eventLog] };
  }

  /** No persistent file handles are kept open; present for symmetry and future backends. */
  async close(): Promise<void> {
    this.cache.clear();
    this.indexes.clear();
  }

  private assertInitialized(): void {
    if (!this.initialized) throw new DatabaseError('DATABASE_IO_ERROR', 'Database has not been initialized. Call init() first.');
  }

  /* --------------------------- Journal / recovery -------------------------- */

  private async recoverJournal(): Promise<boolean> {
    const raw = await readTextIfExists(this.journalPath);
    if (raw === null) return false;
    let journal: Journal | null = null;
    try {
      const json = parseJsonSafely(raw);
      if (!json.ok) throw new Error(`Invalid JSON: ${json.error}`);
      const parsed = JournalSchema.safeParse(json.value);
      if (!parsed.success) throw new Error(`Invalid journal format: ${formatIssues(parsed.error)}`);
      journal = parsed.data;
    } catch (error) {
      await fs.mkdir(this.corruptDir, { recursive: true });
      const quarantinePath = path.join(this.corruptDir, `journal-${compactTimestamp(this.clock())}-${randomToken(3)}.json`);
      await atomicWriteFile(quarantinePath, raw, { fsyncDir: false }).catch(() => undefined);
      await safeUnlink(this.journalPath).catch(() => undefined);
      this.pushEvent('warning', `Unreadable transaction journal was quarantined: ${(error as Error).message}`, { severity: 'warn' });
      return false;
    }

    let rolledBack = 0;
    for (const entry of [...journal.entries].reverse()) {
      if (!this.defs.has(entry.collection)) continue;
      const target = this.filePath(entry.collection);
      const current = await readTextIfExists(target);
      const currentSha = current === null ? null : sha256Hex(current);
      if (currentSha === entry.newSha256) {
        if (entry.previousExists && entry.previousContent !== null) {
          await atomicWriteFile(target, entry.previousContent);
        } else {
          await safeUnlink(target);
        }
        rolledBack += 1;
      }
      // Otherwise the rename for this entry had not happened yet (or content is unchanged): nothing to do.
    }
    for (const entry of journal.entries) {
      await safeUnlink(this.tempPath(entry.collection, journal.txId)).catch(() => undefined);
    }
    await safeUnlink(this.journalPath);
    this.cache.clear();
    this.indexes.clear();
    this.pushEvent('journal_recovered', `Rolled back interrupted transaction ${journal.txId} (${rolledBack} file(s) restored).`, {
      severity: 'warn',
      details: { txId: journal.txId, rolledBack },
    });
    return true;
  }

  /* --------------------------- Backups & persistence ----------------------- */

  private async maybeBackup(name: string, reason: string, force: boolean): Promise<BackupInfo | null> {
    const filePath = this.filePath(name);
    const stat = await statIfExists(filePath);
    if (!stat) return null;
    const normalizedReason = reason.toLowerCase();
    if (!force && !FORCED_BACKUP_REASONS.has(normalizedReason)) {
      const existing = await this.backups.latest(name);
      const newest = existing[0];
      if (newest) {
        const newestTs = Date.parse(newest.createdAt);
        if (!Number.isNaN(newestTs) && this.clock().getTime() - newestTs < this.policy.minIntervalMs) return null;
      }
    }
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      this.logger.warn(`Could not read '${name}' for backup: ${(error as Error).message}`);
      return null;
    }
    const info = await this.backups.createBackup(name, raw, normalizedReason);
    this.pushEvent('backup_created', `Backup created for '${name}' (${info.reason}).`, {
      collection: name,
      severity: 'info',
      details: { backupId: info.id },
    });
    return info;
  }

  private updateCache(name: string, data: unknown, stat: { mtimeMs: number; size: number }): void {
    const previous = this.cache.get(name);
    this.cache.set(name, { data, mtimeMs: stat.mtimeMs, size: stat.size });
    const index = this.indexes.get(name);
    if (index && previous && index.dataRef === previous.data && previous.data !== data) {
      this.indexes.delete(name);
    }
  }

  /** Persist already-validated data. Must be called with the collection lock held. */
  private async persistEnvelope(def: AnyDef, data: unknown, options: { writeBackup: boolean; reason?: string; forceBackup?: boolean }): Promise<void> {
    const filePath = this.filePath(def.name);
    if (options.writeBackup) {
      await this.maybeBackup(def.name, options.reason ?? 'write', options.forceBackup ?? false);
    }
    const content = this.serialize(def, data);
    await atomicWriteFile(filePath, content);
    const stat = await statIfExists(filePath);
    if (stat) this.updateCache(def.name, data, stat);
  }

  /**
   * Ensure a collection is loaded, validated and at the current schema version.
   * Must be called with the collection lock held. Handles migrations and corruption recovery.
   * Returns the (possibly repaired) data actually stored on disk / in cache.
   */
  private async ensureLoaded(def: AnyDef, options: LoadOptions): Promise<unknown> {
    const name = def.name;
    const filePath = this.filePath(name);
    const stat = await statIfExists(filePath);
    const cached = this.cache.get(name);
    if (stat && cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.data;

    if (!stat) {
      // File does not exist yet: defaults are used and persisted on first write.
      if (cached) {
        this.cache.delete(name);
        this.indexes.delete(name);
      }
      return this.validate(def, def.defaultValue());
    }

    let text: string;
    try {
      text = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.validate(def, def.defaultValue());
      throw new DatabaseError('DATABASE_IO_ERROR', `Unable to read '${name}': ${(error as Error).message}`, { collection: name, cause: error });
    }

    const parsed = this.parseEnvelope(text);
    if (!parsed.ok) return this.recoverCorrupted(def, text, parsed.problem);
    const envelope = parsed.envelope;

    const actualChecksum = createChecksumTag(envelope.data);
    if (actualChecksum !== envelope.checksum) {
      return this.recoverCorrupted(def, text, `Checksum mismatch (envelope ${envelope.checksum}, computed ${actualChecksum}).`);
    }

    if (envelope.schemaVersion > def.schemaVersion) {
      throw new DatabaseError(
        'DATABASE_SCHEMA_TOO_NEW',
        `Collection '${name}' uses schema v${envelope.schemaVersion}, newer than the supported v${def.schemaVersion}. Update OSMIUM before using this data directory.`,
        { collection: name, details: { diskSchemaVersion: envelope.schemaVersion, supported: def.schemaVersion } },
      );
    }

    if (envelope.schemaVersion < def.schemaVersion) {
      if (this.policy.backupOnMigration) await this.maybeBackup(name, 'migration', true);
      const fromVersion = envelope.schemaVersion;
      let migrated: unknown;
      try {
        migrated = this.applyMigrations(def, fromVersion, envelope.data);
      } catch (error) {
        if (error instanceof DatabaseError) throw error;
        throw new DatabaseError('DATABASE_MIGRATION_FAILED', `Migration failed on '${name}': ${(error as Error).message}`, { collection: name, cause: error });
      }
      const validated = def.schema.safeParse(migrated);
      if (!validated.success) {
        throw new DatabaseError('DATABASE_MIGRATION_FAILED', `Migrated data for '${name}' failed validation: ${formatIssues(validated.error)}`, {
          collection: name,
          details: validated.error.issues,
        });
      }
      await this.persistEnvelope(def, validated.data, { writeBackup: false });
      this.pushEvent('migrated', `Migrated '${name}' from schema v${fromVersion} to v${def.schemaVersion}.`, {
        collection: name,
        severity: 'info',
        details: { from: fromVersion, to: def.schemaVersion },
      });
      return (this.cache.get(name) as CacheEntry).data;
    }

    const validated = def.schema.safeParse(envelope.data);
    if (!validated.success) {
      return this.recoverCorrupted(def, text, `Stored data failed schema validation: ${formatIssues(validated.error)}`);
    }
    this.updateCache(name, validated.data, stat);
    return validated.data;
  }

  /** Quarantine a corrupted file and restore from the newest valid backup, or reset to defaults. */
  private async recoverCorrupted(def: AnyDef, rawText: string, problem: string): Promise<unknown> {
    const name = def.name;
    await fs.mkdir(this.corruptDir, { recursive: true });
    const quarantineName = `${name}-${compactTimestamp(this.clock())}-${randomToken(3)}.json`;
    await atomicWriteFile(path.join(this.corruptDir, quarantineName), rawText, { fsyncDir: false });
    this.pushEvent('quarantined', `Quarantined corrupted '${name}' data as .corrupt/${quarantineName}: ${problem}`, {
      collection: name,
      severity: 'warn',
      details: { quarantineFile: quarantineName, problem },
    });

    const candidates = await this.backups.latest(name);
    for (const info of candidates) {
      try {
        const { content } = await this.backups.readBackup(info.id);
        const parsed = this.parseEnvelope(content);
        if (!parsed.ok) continue;
        const envelope = parsed.envelope;
        if (createChecksumTag(envelope.data) !== envelope.checksum) continue;
        if (envelope.schemaVersion > def.schemaVersion) continue;
        let data: unknown = envelope.data;
        if (envelope.schemaVersion < def.schemaVersion) data = this.applyMigrations(def, envelope.schemaVersion, data);
        const validated = def.schema.safeParse(data);
        if (!validated.success) continue;
        await this.persistEnvelope(def, validated.data, { writeBackup: false });
        this.pushEvent('recovered_from_backup', `Restored '${name}' from backup ${info.id} after corruption.`, {
          collection: name,
          severity: 'warn',
          details: { backupId: info.id, problem },
        });
        return (this.cache.get(name) as CacheEntry).data;
      } catch {
        // Try the next older backup.
      }
    }

    this.incidents += 1;
    const fallback = this.validate(def, def.defaultValue());
    await this.persistEnvelope(def, fallback, { writeBackup: false });
    this.pushEvent('corruption_reset', `Collection '${name}' was corrupted and no valid backup existed. It was reset to defaults; the original file is preserved under .corrupt/.`, {
      collection: name,
      severity: 'error',
      details: { problem, quarantineFile: quarantineName },
    });
    return (this.cache.get(name) as CacheEntry).data;
  }

  /* -------------------------------- Reading -------------------------------- */

  /** @internal Load current data for a collection (returns the internal cached reference — do not mutate). */
  async loadCurrentData(name: string): Promise<unknown> {
    this.assertInitialized();
    const def = this.getDef(name);
    const filePath = this.filePath(name);
    const stat = await statIfExists(filePath);
    const cached = this.cache.get(name);
    if (stat && cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.data;
    if (!stat && !cached) {
      // No file on disk yet: defaults are authoritative. Do not persist on read.
      return this.validate(def, def.defaultValue());
    }
    return this.withLocks([name], async () => this.ensureLoaded(def, { reason: 'read' }));
  }

  /** @internal Read a deep copy of the collection data. */
  async readData(name: string): Promise<unknown> {
    return structuredClone(await this.loadCurrentData(name));
  }

  /** @internal Find records where `record[field] === value`, using an in-memory index when configured. */
  async findByField(name: string, field: string, value: unknown): Promise<unknown[]> {
    const def = this.getDef(name);
    const data = await this.loadCurrentData(name);
    if (!Array.isArray(data)) return [];
    if (def.indexes?.includes(field)) {
      const maps = this.getIndex(def, data);
      const bucket = maps.get(field)?.get(indexKey(value) ?? '\u0000missing') ?? [];
      return structuredClone(bucket);
    }
    return structuredClone((data as Array<Record<string, unknown>>).filter((record) => indexKey(record?.[field]) === indexKey(value)));
  }

  private getIndex(def: AnyDef, data: unknown): Map<string, Map<string, unknown[]>> {
    const existing = this.indexes.get(def.name);
    if (existing && existing.dataRef === data) return existing.maps;
    const maps = new Map<string, Map<string, unknown[]>>();
    for (const field of def.indexes ?? []) {
      const map = new Map<string, unknown[]>();
      if (Array.isArray(data)) {
        for (const record of data as Array<Record<string, unknown>>) {
          const key = indexKey(record?.[field]);
          if (key === null) continue;
          const bucket = map.get(key);
          if (bucket) bucket.push(record);
          else map.set(key, [record]);
        }
      }
      maps.set(field, map);
    }
    this.indexes.set(def.name, { dataRef: data, maps });
    return maps;
  }

  /** @internal Index size statistics for diagnostics and tests. */
  getIndexStats(name: string): { field: string; buckets: number; entries: number }[] {
    const entry = this.indexes.get(name);
    if (!entry) return [];
    return [...entry.maps.entries()].map(([field, map]) => ({
      field,
      buckets: map.size,
      entries: [...map.values()].reduce((sum, bucket) => sum + bucket.length, 0),
    }));
  }

  /* ------------------------------ Transactions ----------------------------- */

  /**
   * Run `fn` inside an atomic transaction over the given collections. Every collection listed
   * is locked, loaded and passed as a draft. On return, all dirty drafts are validated and
   * committed together through a rollback journal. If `fn` throws, nothing is written.
   */
  async transaction<R>(names: string[], fn: (tx: DbTransaction) => Promise<R> | R, options: TransactionOptions = {}): Promise<R> {
    this.assertInitialized();
    if (names.length === 0) throw new DatabaseError('DATABASE_CONFLICT', 'A transaction needs at least one collection.');
    const unique = [...new Set(names)].sort();
    return this.withLocks(unique, async () => {
      const drafts = new Map<string, unknown>();
      for (const name of unique) {
        const def = this.getDef(name);
        const data = await this.ensureLoaded(def, { reason: 'transaction' });
        drafts.set(name, structuredClone(data));
      }
      const dirtySet = new Set<string>();
      const tx = new DbTransaction(this.defs, drafts, dirtySet);
      let result: R;
      try {
        result = await fn(tx);
      } finally {
        tx.close();
      }
      if (dirtySet.size > 0) await this.commitTransaction(tx, options);
      return result;
    });
  }

  private async commitTransaction(tx: DbTransaction, options: TransactionOptions): Promise<void> {
    const dirtyNames = tx.dirtyNames().sort();
    const prepared: PreparedWrite[] = [];

    for (const name of dirtyNames) {
      const def = this.getDef(name);
      const draft = tx.drafts.get(name);
      const parsed = def.schema.safeParse(draft);
      if (!parsed.success) {
        throw new DatabaseError('DATABASE_VALIDATION_FAILED', `Validation failed for collection '${name}': ${formatIssues(parsed.error)}`, {
          collection: name,
          details: parsed.error.issues,
        });
      }
      const content = this.serialize(def, parsed.data);
      const previousContent = await readTextIfExists(this.filePath(name));
      prepared.push({ name, def, data: parsed.data, content, newSha: sha256Hex(content), previousContent });
    }

    // Policy-driven backups of previous state (rollback itself uses the journal snapshot).
    for (const item of prepared) {
      if (item.previousContent === null) continue;
      try {
        await this.maybeBackup(item.name, options.reason ?? 'transaction', options.forceBackup ?? false);
      } catch (error) {
        this.logger.warn(`Backup before write failed for '${item.name}': ${(error as Error).message}`, { collection: item.name });
      }
    }

    const txId = randomToken(6);
    const journal: Journal = {
      format: 'osmium-json-db-journal',
      txId,
      startedAt: this.clock().toISOString(),
      entries: prepared.map((item) => ({
        collection: item.name,
        newSha256: item.newSha,
        previousExists: item.previousContent !== null,
        previousContent: item.previousContent,
      })),
    };

    try {
      await atomicWriteFile(this.journalPath, JSON.stringify(journal));
      for (const item of prepared) {
        const tempPath = this.tempPath(item.name, txId);
        await writeTempFile(tempPath, item.content);
        item.tempPath = tempPath;
      }
      for (const item of prepared) {
        await renameWithRetry(item.tempPath as string, this.filePath(item.name));
      }
    } catch (error) {
      this.logger.error(`Transaction commit failed; rolling back ${prepared.length} collection(s).`, { error: (error as Error).message });
      for (const item of [...prepared].reverse()) {
        try {
          if (item.previousContent !== null) await atomicWriteFile(this.filePath(item.name), item.previousContent);
          else await safeUnlink(this.filePath(item.name));
        } catch (rollbackError) {
          this.pushEvent('warning', `Rollback of '${item.name}' failed after a commit error: ${(rollbackError as Error).message}`, {
            collection: item.name,
            severity: 'error',
          });
        }
        this.cache.delete(item.name);
        this.indexes.delete(item.name);
        if (item.tempPath) await safeUnlink(item.tempPath).catch(() => undefined);
      }
      await safeUnlink(this.journalPath).catch(() => undefined);
      if (error instanceof DatabaseError) throw error;
      throw new DatabaseError('DATABASE_IO_ERROR', `Transaction commit failed: ${(error as Error).message}`, {
        cause: error,
        details: { collections: dirtyNames },
      });
    }

    // Committed: remove journal, then refresh caches (failures here must not roll back).
    try {
      await safeUnlink(this.journalPath);
    } catch (error) {
      this.logger.warn(`Could not remove transaction journal: ${(error as Error).message}`);
    }
    for (const item of prepared) {
      try {
        const stat = await statIfExists(this.filePath(item.name));
        if (stat) this.updateCache(item.name, item.data, stat);
      } catch {
        this.cache.delete(item.name);
      }
    }
  }

  /* --------------------------------- Facades ------------------------------- */

  /** Typed facade for a record-array collection. */
  collection<T extends { id: string }>(name: string): RecordCollection<T> {
    const def = this.getDef(name);
    if (def.kind !== 'records') throw new DatabaseError('DATABASE_CONFLICT', `Collection '${name}' is a document collection; use db.document().`, { collection: name });
    return new RecordCollection<T>(this, name);
  }

  /** Typed facade for a singleton document collection. */
  document<T>(name: string): DocumentStore<T> {
    const def = this.getDef(name);
    if (def.kind !== 'document') throw new DatabaseError('DATABASE_CONFLICT', `Collection '${name}' is a records collection; use db.collection().`, { collection: name });
    return new DocumentStore<T>(this, name);
  }

  /** @internal registered collection names (sorted). */
  registeredCollections(): string[] {
    return [...this.defs.keys()].sort();
  }

  /** @internal Force-backup policy lookup for destructive operations. */
  shouldForceBackup(kind: 'destructive' | 'restore' | 'import'): boolean {
    if (kind === 'destructive') return this.policy.backupOnDestructiveReplace;
    if (kind === 'restore') return this.policy.backupOnRestore;
    return this.policy.backupOnImport;
  }

  /* --------------------------------- Backups ------------------------------- */

  /** List available backups (newest first), optionally filtered by collection. */
  async listBackups(collection?: string): Promise<BackupInfo[]> {
    if (collection) this.getDef(collection);
    return this.backups.list(collection);
  }

  /** Create a manual backup snapshot for every existing collection file. */
  async createBackup(reason = 'manual'): Promise<BackupInfo[]> {
    const created: BackupInfo[] = [];
    for (const name of this.registeredCollections()) {
      await this.withLocks([name], async () => {
        const info = await this.maybeBackup(name, reason, true);
        if (info) created.push(info);
      });
    }
    return created;
  }

  /** Restore one collection from a stored backup. Requires explicit confirmation. */
  async restoreBackup(backupId: string, options: { confirm: boolean }): Promise<BackupRestoreResult> {
    this.assertInitialized();
    if (options.confirm !== true) {
      throw new DatabaseError('DATABASE_CONFLICT', 'Restoring a backup requires explicit confirmation (confirm: true).');
    }
    const { collection } = this.backups.resolveBackupPath(backupId);
    const def = this.getDef(collection);
    const { content } = await this.backups.readBackup(backupId);

    return this.transaction(
      [collection],
      (tx) => {
        const parsed = this.parseEnvelope(content);
        if (!parsed.ok) throw new DatabaseError('DATABASE_IMPORT_INVALID', `Backup '${backupId}' is not a valid database file: ${parsed.problem}`);
        const envelope = parsed.envelope;
        if (createChecksumTag(envelope.data) !== envelope.checksum) {
          throw new DatabaseError('DATABASE_IMPORT_INVALID', `Backup '${backupId}' failed its checksum verification.`);
        }
        if (envelope.schemaVersion > def.schemaVersion) {
          throw new DatabaseError('DATABASE_SCHEMA_TOO_NEW', `Backup '${backupId}' uses schema v${envelope.schemaVersion}, newer than supported v${def.schemaVersion}.`);
        }
        let data: unknown = envelope.data;
        if (envelope.schemaVersion < def.schemaVersion) data = this.applyMigrations(def, envelope.schemaVersion, data);
        const validated = def.schema.safeParse(data);
        if (!validated.success) {
          throw new DatabaseError('DATABASE_IMPORT_INVALID', `Backup '${backupId}' failed validation: ${formatIssues(validated.error)}`);
        }
        if (def.kind === 'records') {
          (tx.collection(collection) as TxCollection<{ id: string }>).setAll(validated.data as Array<{ id: string }>);
        } else {
          tx.document(collection).set(validated.data);
        }
        return {
          backupId,
          collection,
          records: Array.isArray(validated.data) ? validated.data.length : null,
          restoredAt: this.clock().toISOString(),
        };
      },
      { reason: 'restore', forceBackup: this.policy.backupOnRestore },
    ).then((result) => {
      this.pushEvent('restored_backup', `Restored '${collection}' from backup ${backupId}.`, { collection, severity: 'warn', details: { backupId } });
      return result;
    });
  }

  /* ------------------------------ Export / import -------------------------- */

  /** Export all collections (validated, current schema version) as a portable JSON bundle. */
  async exportBundle(): Promise<BackupBundle> {
    this.assertInitialized();
    const collections: Record<string, BackupBundleCollection> = {};
    for (const name of this.registeredCollections()) {
      const def = this.getDef(name);
      const data = await this.readData(name);
      collections[name] = {
        schemaVersion: def.schemaVersion,
        updatedAt: this.clock().toISOString(),
        checksum: createChecksumTag(data),
        data,
      };
    }
    return {
      format: 'osmium-backup-bundle',
      bundleVersion: 1,
      exportedAt: this.clock().toISOString(),
      app: { name: 'osmium', version: this.appVersion },
      collections,
    };
  }

  /**
   * Validate (dry-run) or apply a backup bundle. Applying requires `mode: 'replace'` and
   * `confirm: true`; a safety backup of every collection is taken first.
   */
  async importBundle(input: unknown, options: { mode?: 'validate' | 'replace'; confirm?: boolean } = {}): Promise<ImportReport> {
    this.assertInitialized();
    const mode = options.mode ?? 'validate';
    const report: ImportReport = {
      dryRun: mode !== 'replace',
      ok: false,
      applied: false,
      bundleExportedAt: null,
      collections: [],
      errors: [],
      ignoredCollections: [],
    };

    const bundleParsed = BundleSchema.safeParse(input);
    if (!bundleParsed.success) {
      report.errors.push(`Invalid backup bundle: ${formatIssues(bundleParsed.error)}`);
      return report;
    }
    const bundle = bundleParsed.data;
    report.bundleExportedAt = bundle.exportedAt;
    const known = new Set(this.registeredCollections());
    report.ignoredCollections = Object.keys(bundle.collections).filter((name) => !known.has(name));

    const targets = new Map<string, unknown>();
    for (const name of this.registeredCollections()) {
      const def = this.getDef(name);
      const entry = bundle.collections[name] as z.infer<typeof BundleCollectionSchema> | undefined;
      const item: ImportCollectionReport = { name, present: Boolean(entry), status: 'ok', records: null, issues: [] };
      if (!entry) {
        item.status = 'missing';
        item.issues.push('Collection is absent from the bundle; it will be reset to defaults on restore.');
        report.collections.push(item);
        continue;
      }
      const actualChecksum = createChecksumTag(entry.data);
      if (actualChecksum !== entry.checksum) {
        item.status = 'invalid';
        item.issues.push(`Checksum mismatch (bundle ${entry.checksum}, computed ${actualChecksum}).`);
        report.collections.push(item);
        continue;
      }
      if (entry.schemaVersion > def.schemaVersion) {
        item.status = 'invalid';
        item.issues.push(`Bundle schema v${entry.schemaVersion} is newer than supported v${def.schemaVersion}.`);
        report.collections.push(item);
        continue;
      }
      try {
        let data: unknown = entry.data;
        if (entry.schemaVersion < def.schemaVersion) {
          data = this.applyMigrations(def, entry.schemaVersion, data);
          item.status = 'migrated';
        }
        const validated = def.schema.safeParse(data);
        if (!validated.success) {
          item.status = 'invalid';
          item.issues.push(`Validation failed: ${formatIssues(validated.error)}`);
          report.collections.push(item);
          continue;
        }
        item.records = Array.isArray(validated.data) ? validated.data.length : null;
        targets.set(name, validated.data);
      } catch (error) {
        item.status = 'invalid';
        item.issues.push((error as Error).message);
      }
      report.collections.push(item);
    }

    const hasInvalid = report.collections.some((item) => item.status === 'invalid');
    report.ok = !hasInvalid && report.errors.length === 0;
    if (!report.ok || mode !== 'replace') return report;
    if (options.confirm !== true) {
      report.errors.push('Applying a backup bundle requires explicit confirmation (confirm: true).');
      report.ok = false;
      return report;
    }

    const allNames = this.registeredCollections();
    await this.transaction(
      allNames,
      (tx) => {
        for (const name of allNames) {
          const def = this.getDef(name);
          const data = targets.has(name) ? targets.get(name) : this.validate(def, def.defaultValue());
          if (def.kind === 'records') {
            (tx.collection(name) as TxCollection<{ id: string }>).setAll(data as Array<{ id: string }>);
          } else {
            tx.document(name).set(data);
          }
        }
      },
      { reason: 'import', forceBackup: this.policy.backupOnImport },
    );
    report.applied = true;
    this.pushEvent('imported', `Imported backup bundle from ${bundle.exportedAt} (${targets.size} collection(s) replaced).`, {
      severity: 'warn',
      details: { bundleExportedAt: bundle.exportedAt, ignoredCollections: report.ignoredCollections },
    });
    return report;
  }

  /* ---------------------------- Integrity / health ------------------------- */

  private async inspectRaw(def: AnyDef): Promise<CollectionDiagnostics> {
    const name = def.name;
    const filePath = this.filePath(name);
    const stat = await statIfExists(filePath);
    const backupList = await this.backups.list(name);
    const base: CollectionDiagnostics = {
      name,
      kind: def.kind,
      description: def.description,
      file: `${name}.json`,
      exists: Boolean(stat),
      sizeBytes: stat?.size ?? 0,
      records: null,
      expectedSchemaVersion: def.schemaVersion,
      diskSchemaVersion: null,
      integrity: 'missing',
      issues: [],
      backupCount: backupList.length,
      latestBackupAt: backupList[0]?.createdAt ?? null,
      indexedFields: def.indexes ?? [],
    };
    if (!stat) {
      base.issues.push('File does not exist yet; defaults will be used until the first write.');
      return base;
    }
    let text: string;
    try {
      text = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      base.integrity = 'error';
      base.issues.push(`Unable to read file: ${(error as Error).message}`);
      return base;
    }
    const parsed = this.parseEnvelope(text);
    if (!parsed.ok) {
      base.integrity = 'corrupt';
      base.issues.push(parsed.problem);
      return base;
    }
    const envelope = parsed.envelope;
    base.diskSchemaVersion = envelope.schemaVersion;
    const checksumOk = createChecksumTag(envelope.data) === envelope.checksum;
    if (!checksumOk) base.issues.push('Checksum mismatch: file content was modified outside the database engine or is damaged.');

    if (envelope.schemaVersion > def.schemaVersion) {
      base.integrity = 'error';
      base.issues.push(`Schema v${envelope.schemaVersion} is newer than supported v${def.schemaVersion}.`);
      return base;
    }
    if (envelope.schemaVersion < def.schemaVersion) {
      base.integrity = checksumOk ? 'outdated' : 'corrupt';
      base.issues.push(`Schema v${envelope.schemaVersion} is older than expected v${def.schemaVersion}; migration pending.`);
      return base;
    }
    const validated = def.schema.safeParse(envelope.data);
    if (!validated.success) {
      base.integrity = 'corrupt';
      base.issues.push(`Schema validation failed: ${formatIssues(validated.error)}`);
      return base;
    }
    base.records = Array.isArray(validated.data) ? validated.data.length : null;
    base.integrity = checksumOk ? 'ok' : 'corrupt';
    return base;
  }

  /** Health diagnostics for the database directory and every registered collection. */
  async diagnostics(): Promise<DatabaseDiagnostics> {
    const collections: CollectionDiagnostics[] = [];
    for (const def of this.defs.values()) collections.push(await this.inspectRaw(def));
    const dirEntries = await listDirSafe(this.dataDir);
    const strayLockFiles = dirEntries.filter((entry) => entry.endsWith('.lock'));
    const strayTempFiles = dirEntries.filter((entry) => entry.endsWith('.tmp'));
    const journalPending = await pathExists(this.journalPath);
    const ok = !journalPending && collections.every((item) => item.integrity !== 'corrupt' && item.integrity !== 'error');
    return {
      dataDir: this.dataDir,
      backupDir: this.backupDir,
      journalPending,
      strayLockFiles,
      strayTempFiles,
      ok,
      totalSizeBytes: collections.reduce((sum, item) => sum + item.sizeBytes, 0),
      checkedAt: this.clock().toISOString(),
      backupPolicy: { ...this.policy },
      collections,
      recentEvents: this.events.slice(-25),
      recoveryIncidents: this.incidents,
      environment: { pid: process.pid, node: process.version, platform: process.platform },
    };
  }

  /** Read-only integrity check (envelope, checksum, schema, versions, stray journal files). */
  async verifyIntegrity(name?: string): Promise<IntegrityReport> {
    const defs = name ? [this.getDef(name)] : [...this.defs.values()];
    const collections: IntegrityCollectionReport[] = [];
    const allIssues: IntegrityIssue[] = [];
    for (const def of defs) {
      const info = await this.inspectRaw(def);
      const issues: IntegrityIssue[] = [];
      for (const message of info.issues) {
        let severity: 'error' | 'warning' = 'error';
        if (info.integrity === 'missing' || info.integrity === 'outdated') severity = 'warning';
        issues.push({ code: info.integrity.toUpperCase(), severity, message });
      }
      const entry: IntegrityCollectionReport = {
        name: def.name,
        ok: info.integrity !== 'corrupt' && info.integrity !== 'error',
        present: info.exists,
        issues,
        diskSchemaVersion: info.diskSchemaVersion,
        expectedSchemaVersion: def.schemaVersion,
      };
      collections.push(entry);
      allIssues.push(...issues);
    }
    const journalPending = await pathExists(this.journalPath);
    if (journalPending) {
      allIssues.push({ code: 'JOURNAL_PENDING', severity: 'error', message: 'An unfinished transaction journal exists; data will be rolled back on next initialization.' });
    }
    return {
      ok: !journalPending && collections.every((item) => item.ok),
      checkedAt: this.clock().toISOString(),
      issues: allIssues,
      collections,
    };
  }
}

/** Convenience helper: wait briefly (used in tests simulating lock contention). */
export const _internals = { sleep, indexKey };
