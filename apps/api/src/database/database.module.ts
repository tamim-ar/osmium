import { Global, Inject, Injectable, Logger, Module, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import fs from 'node:fs';
import { OsmiumDatabase, type BackupPolicy, type RecordCollection, type DocumentStore, type DbTransaction } from '@osmium/json-database';
import { AppError, ErrorCodes, toAppError } from '@osmium/shared';
import type { IntegrationsDoc, Settings } from '@osmium/types';
import { RUNTIME_CONFIG, type RuntimeConfig } from '../runtime/runtime.config';
import { buildCollections, createDefaultSettings } from './defaults';

/**
 * Owns the single OsmiumDatabase instance for the API process. All persistent state
 * (JSON files, backups, transactions) goes through this service. The Python engine never
 * touches these files directly.
 */
@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  readonly db: OsmiumDatabase;
  private readonly logger = new Logger('Database');
  private ready = false;

  constructor(@Inject(RUNTIME_CONFIG) private readonly runtime: RuntimeConfig) {
    const dbLogger = {
      debug: (message: string, data?: Record<string, unknown>) => this.logger.debug(data ? `${message} ${JSON.stringify(data)}` : message),
      info: (message: string, data?: Record<string, unknown>) => this.logger.log(data ? `${message} ${JSON.stringify(data)}` : message),
      warn: (message: string, data?: Record<string, unknown>) => this.logger.warn(data ? `${message} ${JSON.stringify(data)}` : message),
      error: (message: string, data?: Record<string, unknown>) => this.logger.error(data ? `${message} ${JSON.stringify(data)}` : message),
    };
    this.db = new OsmiumDatabase({
      dataDir: runtime.layout.database,
      backupDir: runtime.layout.databaseBackups,
      collections: buildCollections(runtime.env),
      appVersion: runtime.appVersion,
      backupPolicy: { maxBackupsPerCollection: 10, minIntervalMs: 60_000 },
      logger: dbLogger,
    });
  }

  async onModuleInit(): Promise<void> {
    const settingsFile = `${this.runtime.layout.database}/settings.json`;
    const hadSettingsFile = fs.existsSync(settingsFile);
    const report = await this.db.init();
    if (!hadSettingsFile) {
      // Persist initial settings so the generated pairing salt stays stable across restarts.
      await this.db.document<Settings>('settings').set(createDefaultSettings(this.runtime.env));
    }
    const integrationsFile = `${this.runtime.layout.database}/integrations.json`;
    if (!fs.existsSync(integrationsFile)) {
      await this.db.document<IntegrationsDoc>('integrations').set({ github: null, updatedAt: new Date().toISOString() });
    }
    const settings = await this.db.document<Settings>('settings').get();
    this.applyBackupPolicy(settings);
    if (report.journalRecovered) this.logger.warn('Recovered an interrupted transaction from the journal during startup.');
    if (this.db.recoveryIncidents > 0) this.logger.error(`${this.db.recoveryIncidents} collection(s) had to be reset after corruption without a valid backup.`);
    this.ready = true;
  }

  async onModuleDestroy(): Promise<void> {
    await this.db.close();
  }

  /** Update the live backup policy from persisted settings. */
  applyBackupPolicy(settings: Pick<Settings, 'database'>): void {
    const update: Partial<BackupPolicy> = {
      maxBackupsPerCollection: settings.database.backupRetention,
      minIntervalMs: settings.database.minBackupIntervalMs,
    };
    Object.assign(this.db.policy, update);
  }

  get isReady(): boolean {
    return this.ready;
  }

  collection<T extends { id: string }>(name: string): RecordCollection<T> {
    return this.db.collection<T>(name);
  }

  document<T>(name: string): DocumentStore<T> {
    return this.db.document<T>(name);
  }

  transaction<R>(names: string[], fn: (tx: DbTransaction) => Promise<R> | R, options?: { reason?: string; forceBackup?: boolean }): Promise<R> {
    return this.db.transaction(names, fn, options);
  }

  /** Load a record or throw a 404 AppError with a friendly message. */
  async requireRecord<T extends { id: string }>(collection: string, id: string, entity: string): Promise<T> {
    const record = await this.collection<T>(collection).get(id);
    if (!record) throw new AppError(`${entity} '${id}' was not found.`, { code: ErrorCodes.NOT_FOUND, status: 404 });
    return record;
  }
}

@Injectable()
export class CountersService {
  constructor(private readonly database: DatabaseService) {}

  /**
   * Allocate the next human-readable code (e.g. `REQ-0001`). Must be called inside a
   * transaction that includes the `counters` collection so the increment commits atomically.
   */
  next(tx: DbTransaction, prefix: string): string {
    const counters = tx.document<Record<string, number>>('counters');
    const current = counters.get() ?? {};
    const nextValue = (current[prefix] ?? 0) + 1;
    counters.set({ ...current, [prefix]: nextValue });
    return `${prefix}-${String(nextValue).padStart(4, '0')}`;
  }
}

@Global()
@Module({
  providers: [DatabaseService, CountersService],
  exports: [DatabaseService, CountersService],
})
export class DatabaseModule {}

export { toAppError };
