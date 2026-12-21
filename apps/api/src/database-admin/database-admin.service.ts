import { Injectable } from '@nestjs/common';
import type { BackupBundle, BackupInfo, BackupRestoreResult, DatabaseDiagnostics, ImportReport, IntegrityReport } from '@nexora/json-database';
import type { Settings } from '@nexora/types';
import { AppError, nowIso } from '@nexora/shared';
import { z } from 'zod';
import { DatabaseService } from '../database/database.module';
import { ActivityService, NotificationsService } from '../activity/activity.module';
import { parseOrThrow, requireConfirm } from '../common/zod';
import { byNewest } from '../common/helpers';

export const BackupCreateInputSchema = z.object({
  reason: z.string().trim().min(1).max(120).optional(),
});
export type BackupCreateInput = z.infer<typeof BackupCreateInputSchema>;

export const BackupRestoreInputSchema = z.object({
  backupId: z.string().trim().min(1).max(400),
  confirm: z.boolean().optional(),
});
export type BackupRestoreInput = z.infer<typeof BackupRestoreInputSchema>;

export const ImportInputSchema = z.object({
  bundle: z.unknown(),
  mode: z.enum(['validate', 'replace']).optional(),
  confirm: z.boolean().optional(),
});
export type ImportInput = z.infer<typeof ImportInputSchema>;

@Injectable()
export class DatabaseAdminService {
  constructor(
    private readonly database: DatabaseService,
    private readonly activity: ActivityService,
    private readonly notifications: NotificationsService,
  ) {}

  private get db() {
    return this.database.db;
  }

  status(): Promise<DatabaseDiagnostics> {
    return this.db.diagnostics();
  }

  integrity(collection?: string): Promise<IntegrityReport> {
    return this.db.verifyIntegrity(collection || undefined);
  }

  async backups(collection?: string): Promise<{ backups: BackupInfo[]; totalSizeBytes: number; backupDir: string }> {
    const backups = await this.db.listBackups(collection || undefined);
    return {
      backups: backups.sort(byNewest((item) => item.createdAt)),
      totalSizeBytes: backups.reduce((sum, item) => sum + item.sizeBytes, 0),
      backupDir: this.database.db.backupDir,
    };
  }

  async createBackup(input: BackupCreateInput = {}): Promise<{ created: BackupInfo[]; createdAt: string }> {
    const parsed = parseOrThrow(BackupCreateInputSchema, input ?? {}, 'Invalid backup request');
    const reason = parsed.reason ?? 'manual';
    const created = await this.db.createBackup(reason);
    await this.activity.record({
      type: 'database.backup_created',
      entityType: 'database',
      entityId: 'database',
      summary: `Created a manual database backup (${created.length} collection(s))`,
      metadata: { reason, collections: created.map((item) => item.collection) },
    });
    return { created, createdAt: nowIso() };
  }

  async restore(input: BackupRestoreInput): Promise<BackupRestoreResult> {
    const parsed = parseOrThrow(BackupRestoreInputSchema, input, 'Invalid restore request');
    requireConfirm(
      parsed.confirm,
      'Restoring a backup replaces the current contents of that collection (a safety backup is taken first). Pass confirm=true to proceed.',
    );
    const result = await this.db.restoreBackup(parsed.backupId, { confirm: true });
    if (result.collection === 'settings') {
      const settings = await this.db.document<Settings>('settings').get();
      this.database.applyBackupPolicy(settings);
    }
    await this.activity.record({
      type: 'database.backup_restored',
      entityType: 'database',
      entityId: result.collection,
      summary: `Restored collection '${result.collection}' from backup ${result.backupId}`,
      metadata: { backupId: result.backupId, records: result.records },
    });
    await this.notifications.create({
      type: 'backup',
      severity: 'warning',
      title: `Restored collection '${result.collection}' from backup`,
      message: `Backup ${result.backupId} was restored${result.records !== null ? ` (${result.records} record(s))` : ''}. Review the data before continuing work.`,
      link: '/database',
      metadata: { backupId: result.backupId, collection: result.collection },
    });
    return result;
  }

  async exportBundle(): Promise<BackupBundle> {
    const bundle = await this.db.exportBundle();
    await this.activity.record({
      type: 'database.exported',
      entityType: 'database',
      entityId: 'database',
      summary: `Exported ${Object.keys(bundle.collections).length} collection(s) (secrets are never exported)`,
    });
    return bundle;
  }

  async importBundle(input: ImportInput): Promise<ImportReport> {
    const parsed = parseOrThrow(ImportInputSchema, input, 'Invalid import request');
    const mode = parsed.mode ?? 'validate';
    if (parsed.bundle === undefined || parsed.bundle === null || typeof parsed.bundle !== 'object') {
      throw AppError.validation('Provide the parsed backup bundle JSON in the "bundle" field.');
    }
    if (mode === 'replace') {
      requireConfirm(
        parsed.confirm,
        'Importing in replace mode overwrites every collection with the bundle contents (a safety backup is taken first). Run a dry-run validation first and pass confirm=true to proceed.',
      );
    }
    const report = await this.db.importBundle(parsed.bundle, { mode, confirm: parsed.confirm === true });
    if (mode === 'replace' && !report.applied) {
      if (report.errors.length > 0 && report.errors.some((message) => message.includes('explicit confirmation'))) {
        requireConfirm(false, 'Importing in replace mode requires confirm=true.');
      }
      throw new AppError(`The bundle could not be imported: ${report.errors[0] ?? 'validation failed'}`, {
        code: 'DATABASE_IMPORT_INVALID',
        status: 400,
        details: report,
      });
    }
    if (report.applied) {
      const settings = await this.db.document<Settings>('settings').get();
      this.database.applyBackupPolicy(settings);
      await this.activity.record({
        type: 'database.imported',
        entityType: 'database',
        entityId: 'database',
        summary: `Imported backup bundle (${report.collections.filter((item) => item.status !== 'missing').length} collection(s) applied)`,
        metadata: { bundleExportedAt: report.bundleExportedAt },
      });
      await this.notifications.create({
        type: 'backup',
        severity: 'warning',
        title: 'Database restored from an imported bundle',
        message: 'All collections were replaced by the bundle contents. Stored credentials (OS credential store) are not part of bundles and may need to be re-entered.',
        link: '/database',
      });
    }
    return report;
  }
}
