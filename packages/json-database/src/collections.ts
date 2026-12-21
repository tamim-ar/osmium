import type { OsmiumDatabase } from './database';
import { DatabaseError } from './errors';

export interface ReplaceAllOptions {
  /** Reason recorded on the backup created before replacement. */
  reason?: string;
  /** Force a backup regardless of the backup interval. Defaults to the destructive-backup policy. */
  forceBackup?: boolean;
}

/**
 * Typed facade over a record-array collection. Each convenience method runs its own
 * serialized, atomic transaction; use `db.transaction()` when several collections must
 * change together.
 */
export class RecordCollection<T extends { id: string }> {
  constructor(
    private readonly db: OsmiumDatabase,
    readonly name: string,
  ) {}

  list(): Promise<T[]> {
    return this.db.readData(this.name) as Promise<T[]>;
  }

  async get(id: string): Promise<T | undefined> {
    const all = await this.list();
    return all.find((record) => record.id === id);
  }

  async require(id: string): Promise<T> {
    const found = await this.get(id);
    if (!found) throw new DatabaseError('DATABASE_NOT_FOUND', `Record '${id}' was not found in '${this.name}'.`, { collection: this.name });
    return found;
  }

  async count(predicate?: (record: T) => boolean): Promise<number> {
    const all = await this.list();
    return predicate ? all.filter(predicate).length : all.length;
  }

  async find(predicate: (record: T) => boolean): Promise<T[]> {
    return (await this.list()).filter(predicate);
  }

  /** Lookup by an indexed (or scanned) top-level field. */
  findBy(field: string, value: unknown): Promise<T[]> {
    return this.db.findByField(this.name, field, value) as Promise<T[]>;
  }

  /** Insert a new record. Throws DATABASE_CONFLICT when the id already exists. */
  insert(record: T): Promise<T> {
    return this.db.transaction([this.name], (tx) => tx.collection<T>(this.name).insert(record));
  }

  insertMany(records: T[]): Promise<T[]> {
    if (records.length === 0) return Promise.resolve([]);
    return this.db.transaction([this.name], (tx) => {
      const col = tx.collection<T>(this.name);
      for (const record of records) col.insert(record);
      return records;
    });
  }

  /** Update by id. A partial object is shallow-merged; a function receives the current record. */
  update(id: string, updater: Partial<T> | ((current: T) => T)): Promise<T> {
    return this.db.transaction([this.name], (tx) => tx.collection<T>(this.name).update(id, updater));
  }

  upsert(record: T): Promise<T> {
    return this.db.transaction([this.name], (tx) => tx.collection<T>(this.name).upsert(record));
  }

  remove(id: string): Promise<boolean> {
    return this.db.transaction([this.name], (tx) => tx.collection<T>(this.name).remove(id));
  }

  /** Remove all matching records; resolves with the removed records. */
  removeWhere(predicate: (record: T) => boolean): Promise<T[]> {
    return this.db.transaction([this.name], (tx) => {
      const col = tx.collection<T>(this.name);
      const all = col.getAll();
      const removed: T[] = [];
      const kept: T[] = [];
      for (const record of all) {
        if (predicate(record)) removed.push(record);
        else kept.push(record);
      }
      if (removed.length > 0) col.setAll(kept);
      return removed;
    });
  }

  /** Atomically replace the entire record set (backed up according to policy). */
  async replaceAll(records: T[], options: ReplaceAllOptions = {}): Promise<void> {
    await this.db.transaction(
      [this.name],
      (tx) => {
        tx.collection<T>(this.name).setAll(records);
      },
      {
        reason: options.reason ?? 'destructive',
        forceBackup: options.forceBackup ?? this.db.shouldForceBackup('destructive'),
      },
    );
  }
}

/** Typed facade over a singleton document (for example `settings.json`). */
export class DocumentStore<T> {
  constructor(
    private readonly db: OsmiumDatabase,
    readonly name: string,
  ) {}

  get(): Promise<T> {
    return this.db.readData(this.name) as Promise<T>;
  }

  async set(next: T | ((current: T) => T)): Promise<T> {
    return this.db.transaction([this.name], (tx) => {
      const doc = tx.document<T>(this.name);
      const value = typeof next === 'function' ? (next as (current: T) => T)(doc.get()) : next;
      doc.set(value);
      return structuredClone(value);
    });
  }

  update(updater: (current: T) => T): Promise<T> {
    return this.set(updater);
  }
}

export { DatabaseError };
