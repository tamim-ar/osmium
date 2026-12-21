import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile, listDirSafe, randomToken, readTextIfExists, sha256Hex, statIfExists } from './atomic';
import { DatabaseError } from './errors';
import type { BackupInfo, BackupPolicy } from './types';

export const DEFAULT_BACKUP_POLICY: BackupPolicy = {
  maxBackupsPerCollection: 10,
  minIntervalMs: 60_000,
  backupOnMigration: true,
  backupOnRestore: true,
  backupOnImport: true,
  backupOnDestructiveReplace: true,
};

const COLLECTION_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const BACKUP_FILE_PATTERN = /^(\d{8}T\d{9}Z)-([a-z0-9-]+)-([a-f0-9]{6})\.json$/;

export function compactTimestamp(date: Date): string {
  // 20261221T101530123Z — lexicographically sortable
  return date.toISOString().replace(/[-:.]/g, '');
}

export function assertCollectionName(name: string): void {
  if (!COLLECTION_NAME_PATTERN.test(name)) {
    throw new DatabaseError('DATABASE_IO_ERROR', `Invalid collection name '${name}'. Allowed: lowercase letters, digits and dashes.`);
  }
}

/** Manages timestamped, per-collection backup snapshots with configurable retention. */
export class BackupManager {
  constructor(
    readonly backupDir: string,
    readonly policy: BackupPolicy,
    private readonly clock: () => Date,
  ) {}

  collectionDir(collection: string): string {
    assertCollectionName(collection);
    return path.join(this.backupDir, collection);
  }

  /**
   * Store a raw JSON snapshot for a collection and enforce retention.
   * Returns the created backup info.
   */
  async createBackup(collection: string, rawContent: string, reason: string): Promise<BackupInfo> {
    const dir = this.collectionDir(collection);
    await fs.mkdir(dir, { recursive: true });
    const safeReason = reason.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'backup';
    const stamp = compactTimestamp(this.clock());
    const fileName = `${stamp}-${safeReason}-${randomToken(3)}.json`;
    const target = path.join(dir, fileName);
    await atomicWriteFile(target, rawContent, { fsyncDir: false });
    await this.trim(collection);
    return {
      id: `${collection}/${fileName}`,
      collection,
      fileName,
      reason: safeReason,
      createdAt: this.clock().toISOString(),
      sizeBytes: Buffer.byteLength(rawContent, 'utf8'),
    };
  }

  /** List backups, newest first. Optionally filtered to one collection. */
  async list(collection?: string): Promise<BackupInfo[]> {
    const names = collection ? [collection] : await listDirSafe(this.backupDir);
    const infos: BackupInfo[] = [];
    for (const name of names) {
      if (!COLLECTION_NAME_PATTERN.test(name)) continue;
      const dir = path.join(this.backupDir, name);
      const files = await listDirSafe(dir);
      for (const fileName of files) {
        const match = BACKUP_FILE_PATTERN.exec(fileName);
        if (!match) continue;
        const stat = await statIfExists(path.join(dir, fileName));
        if (!stat?.isFile) continue;
        const stamp = match[1] as string;
        const createdAt = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}.${stamp.slice(15, 18)}Z`;
        infos.push({
          id: `${name}/${fileName}`,
          collection: name,
          fileName,
          reason: match[2] as string,
          createdAt: Number.isNaN(Date.parse(createdAt)) ? new Date(stat.mtimeMs).toISOString() : createdAt,
          sizeBytes: stat.size,
        });
      }
    }
    infos.sort((a, b) => (a.fileName < b.fileName ? 1 : a.fileName > b.fileName ? -1 : 0));
    return infos;
  }

  async latest(collection: string): Promise<BackupInfo[]> {
    return this.list(collection);
  }

  /** Resolve a backup id (`<collection>/<fileName>`) to a safe absolute path. */
  resolveBackupPath(backupId: string): { collection: string; fileName: string; filePath: string } {
    if (backupId.includes('..') || backupId.includes('\\') || backupId.startsWith('/')) {
      throw new DatabaseError('DATABASE_IO_ERROR', 'Invalid backup identifier.');
    }
    const parts = backupId.split('/');
    if (parts.length !== 2) throw new DatabaseError('DATABASE_IO_ERROR', 'Invalid backup identifier.');
    const [collection, fileName] = parts as [string, string];
    if (!COLLECTION_NAME_PATTERN.test(collection) || !BACKUP_FILE_PATTERN.test(fileName)) {
      throw new DatabaseError('DATABASE_IO_ERROR', 'Invalid backup identifier.');
    }
    const dir = path.join(this.backupDir, collection);
    const filePath = path.join(dir, fileName);
    if (path.dirname(filePath) !== dir) throw new DatabaseError('DATABASE_IO_ERROR', 'Invalid backup identifier.');
    return { collection, fileName, filePath };
  }

  async readBackup(backupId: string): Promise<{ info: BackupInfo; content: string }> {
    const { collection, fileName, filePath } = this.resolveBackupPath(backupId);
    const content = await readTextIfExists(filePath);
    if (content === null) throw new DatabaseError('DATABASE_NOT_FOUND', `Backup '${backupId}' was not found.`);
    const stat = await statIfExists(filePath);
    const match = BACKUP_FILE_PATTERN.exec(fileName);
    return {
      info: {
        id: backupId,
        collection,
        fileName,
        reason: match?.[2] ?? 'backup',
        createdAt: new Date(stat?.mtimeMs ?? Date.now()).toISOString(),
        sizeBytes: stat?.size ?? Buffer.byteLength(content, 'utf8'),
      },
      content,
    };
  }

  /** Delete oldest backups beyond the retention limit. */
  async trim(collection: string): Promise<string[]> {
    const all = await this.list(collection);
    const excess = all.slice(this.policy.maxBackupsPerCollection);
    const removed: string[] = [];
    for (const info of excess) {
      const { filePath } = this.resolveBackupPath(info.id);
      await fs.rm(filePath, { force: true });
      removed.push(info.id);
    }
    return removed;
  }

  async count(collection: string): Promise<number> {
    return (await this.list(collection)).length;
  }
}

export function createChecksumTag(data: unknown): string {
  return `sha256:${sha256Hex(JSON.stringify(data))}`;
}
