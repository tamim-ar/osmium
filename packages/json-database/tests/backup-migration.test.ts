import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { OsmiumDatabase, type CollectionDefinition, type DatabaseOptions } from '../src';
import { baseCollections, createDb, envelopeText, item, stepClock, type Item } from './helpers';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function setup(overrides: Partial<DatabaseOptions> = {}) {
  const ctx = await createDb(overrides);
  cleanups.push(ctx.cleanup);
  return ctx;
}

describe('backups', () => {
  it('creates routine backups on writes and enforces retention', async () => {
    const { db } = await setup({ clock: stepClock(), backupPolicy: { minIntervalMs: 0, maxBackupsPerCollection: 2 } });
    const items = db.collection<Item>('items');
    await items.insert(item('a')); // no previous file -> no backup
    for (let i = 0; i < 5; i += 1) await items.update('a', { count: i + 1 });
    const backups = await db.listBackups('items');
    expect(backups).toHaveLength(2);
    expect(backups[0]!.createdAt > backups[1]!.createdAt).toBe(true);
    expect(backups.every((b) => b.reason === 'transaction')).toBe(true);
  });

  it('skips routine backups inside the configured interval but always honors manual backups', async () => {
    const { db } = await setup({ backupPolicy: { minIntervalMs: 3_600_000 } });
    const items = db.collection<Item>('items');
    await items.insert(item('a'));
    await items.update('a', { count: 1 });
    await items.update('a', { count: 2 });
    // First update created one routine backup; the second was suppressed by the interval.
    expect(await db.listBackups('items')).toHaveLength(1);
    await db.createBackup();
    const all = await db.listBackups('items');
    expect(all).toHaveLength(2);
    expect(all.some((b) => b.reason === 'manual')).toBe(true);
  });

  it('restores a backup only with explicit confirmation and snapshots the current state first', async () => {
    const { db } = await setup({ clock: stepClock(), backupPolicy: { minIntervalMs: 3_600_000 } });
    const items = db.collection<Item>('items');
    await items.insert(item('a'));
    await items.insert(item('b'));
    const [snapshot] = await db.createBackup();
    await items.insert(item('c'));

    await expect(db.restoreBackup(snapshot!.id, { confirm: false })).rejects.toMatchObject({ code: 'DATABASE_CONFLICT' });
    const restored = await db.restoreBackup(snapshot!.id, { confirm: true });
    expect(restored.collection).toBe('items');
    expect(restored.records).toBe(2);
    expect((await items.list()).map((i) => i.id)).toEqual(['a', 'b']);

    const backups = await db.listBackups('items');
    expect(backups.some((b) => b.reason === 'restore')).toBe(true);
    expect(db.events.some((e) => e.type === 'restored_backup')).toBe(true);
  });

  it('rejects path traversal and corrupted backup files', async () => {
    const { db, backupDir } = await setup({ clock: stepClock() });
    await db.collection<Item>('items').insert(item('a'));
    await expect(db.restoreBackup('items/../../evil.json', { confirm: true })).rejects.toMatchObject({ code: 'DATABASE_IO_ERROR' });
    await expect(db.restoreBackup('items/not-a-backup.json', { confirm: true })).rejects.toMatchObject({ code: 'DATABASE_IO_ERROR' });
    await expect(db.restoreBackup('items/20260101T000000000Z-manual-abcdef.json', { confirm: true })).rejects.toMatchObject({ code: 'DATABASE_NOT_FOUND' });

    await db.createBackup();
    const dir = path.join(backupDir, 'items');
    const [file] = await fs.readdir(dir);
    await fs.writeFile(path.join(dir, file as string), 'corrupted', 'utf8');
    await expect(db.restoreBackup(`items/${file}`, { confirm: true })).rejects.toMatchObject({ code: 'DATABASE_IMPORT_INVALID' });
  });
});

describe('schema migrations', () => {
  const v1 = z.object({ id: z.string(), name: z.string() });
  const v2 = z.object({ id: z.string(), title: z.string(), status: z.literal('active') });
  const v3 = z.object({ id: z.string(), title: z.string(), status: z.literal('active'), priority: z.number() });

  function migrationCollections(): CollectionDefinition<any>[] {
    return [
      {
        name: 'items',
        kind: 'records',
        schema: z.array(v2),
        schemaVersion: 2,
        migrations: [
          {
            from: 1,
            to: 2,
            description: 'rename name -> title and add status',
            up: (data) => (data as z.infer<typeof v1>[]).map((record) => ({ id: record.id, title: record.name, status: 'active' })),
          },
        ],
        defaultValue: () => [],
      },
    ];
  }

  async function seedLegacyFile(dataDir: string, version = 1): Promise<void> {
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dataDir, 'items.json'), envelopeText([{ id: '1', name: 'Legacy' }], version), 'utf8');
  }

  it('migrates stored data, bumps the file version and creates a pre-migration backup', async () => {
    const dir = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'osmium-mig-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const dataDir = path.join(dir, 'database');
    const backupDir = path.join(dir, 'backups');
    await seedLegacyFile(dataDir);

    const db = new OsmiumDatabase({ dataDir, backupDir, collections: migrationCollections(), clock: stepClock() });
    await db.init();
    const items = await db.collection<z.infer<typeof v2>>('items').list();
    expect(items).toEqual([{ id: '1', title: 'Legacy', status: 'active' }]);

    const raw = JSON.parse(await fs.readFile(path.join(dataDir, 'items.json'), 'utf8'));
    expect(raw.schemaVersion).toBe(2);
    expect(db.events.some((e) => e.type === 'migrated')).toBe(true);
    const backups = await db.listBackups('items');
    expect(backups.some((b) => b.reason === 'migration')).toBe(true);
    expect((await db.verifyIntegrity()).ok).toBe(true);
    // Running init again is a no-op.
    const db2 = new OsmiumDatabase({ dataDir, backupDir, collections: migrationCollections() });
    await db2.init();
    expect(db2.events.some((e) => e.type === 'migrated')).toBe(false);
    await db2.close();
  });

  it('applies chained migrations in order', async () => {
    const dir = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'osmium-mig-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const dataDir = path.join(dir, 'database');
    const backupDir = path.join(dir, 'backups');
    await seedLegacyFile(dataDir);
    const collections: CollectionDefinition<any>[] = [
      {
        name: 'items',
        kind: 'records',
        schema: z.array(v3),
        schemaVersion: 3,
        migrations: [
          { from: 1, to: 2, description: 'rename', up: (data) => (data as z.infer<typeof v1>[]).map((r) => ({ id: r.id, title: r.name, status: 'active' })) },
          { from: 2, to: 3, description: 'add priority', up: (data) => (data as z.infer<typeof v2>[]).map((r) => ({ ...r, priority: 1 })) },
        ],
        defaultValue: () => [],
      },
    ];
    const db = new OsmiumDatabase({ dataDir, backupDir, collections });
    await db.init();
    expect(await db.collection<z.infer<typeof v3>>('items').list()).toEqual([{ id: '1', title: 'Legacy', status: 'active', priority: 1 }]);
    expect(JSON.parse(await fs.readFile(path.join(dataDir, 'items.json'), 'utf8')).schemaVersion).toBe(3);
  });

  it('fails safely when a migration step is missing or throws', async () => {
    const dir = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'osmium-mig-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const dataDir = path.join(dir, 'database');
    const backupDir = path.join(dir, 'backups');
    await seedLegacyFile(dataDir);
    const before = await fs.readFile(path.join(dataDir, 'items.json'), 'utf8');

    const gap = new OsmiumDatabase({
      dataDir,
      backupDir,
      collections: [{ ...migrationCollections()[0]!, schemaVersion: 3 }],
    });
    await gap.init(); // startup warning, engine still starts
    await expect(gap.collection('items').list()).rejects.toMatchObject({ code: 'DATABASE_MIGRATION_FAILED' });
    expect(await fs.readFile(path.join(dataDir, 'items.json'), 'utf8')).toBe(before);
    await gap.close();

    const failing = new OsmiumDatabase({
      dataDir,
      backupDir,
      collections: [
        {
          ...migrationCollections()[0]!,
          migrations: [{ from: 1, to: 2, description: 'boom', up: () => { throw new Error('boom'); } }],
        },
      ],
    });
    await failing.init();
    await expect(failing.collection('items').list()).rejects.toMatchObject({ code: 'DATABASE_MIGRATION_FAILED' });
    expect(await fs.readFile(path.join(dataDir, 'items.json'), 'utf8')).toBe(before);
    await failing.close();
  });

  it('rejects invalid migration definitions at construction time', async () => {
    expect(
      () =>
        new OsmiumDatabase({
          dataDir: path.join(require('node:os').tmpdir(), 'osmium-unused'),
          collections: [
            {
              ...baseCollections()[0]!,
              schemaVersion: 2,
              migrations: [{ from: 2, to: 1, description: 'backwards', up: (d) => d }],
            },
          ],
        }),
    ).toThrowError(/Invalid migration/);
  });
});
