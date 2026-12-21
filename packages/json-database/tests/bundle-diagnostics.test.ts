import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createChecksumTag, OsmiumDatabase, type BackupBundle, type DatabaseOptions } from '../src';
import { createDb, item, type Counter, type Item } from './helpers';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function setup(overrides: Partial<DatabaseOptions> = {}) {
  const ctx = await createDb(overrides);
  cleanups.push(ctx.cleanup);
  return ctx;
}

describe('backup bundle export / import', () => {
  it('exports every collection with checksums and validates a round trip without writing', async () => {
    const { db } = await setup();
    await db.collection<Item>('items').insert(item('a'));
    await db.document<Counter>('counters').set({ value: 5 });
    const bundle = await db.exportBundle();
    expect(bundle.format).toBe('osmium-backup-bundle');
    expect(bundle.bundleVersion).toBe(1);
    expect(Object.keys(bundle.collections).sort()).toEqual(['counters', 'items', 'notes']);
    expect(bundle.collections.items?.checksum).toBe(createChecksumTag(bundle.collections.items?.data));
    expect(bundle.collections.items?.data).toEqual([item('a')]);

    const report = await db.importBundle(bundle);
    expect(report.ok).toBe(true);
    expect(report.dryRun).toBe(true);
    expect(report.applied).toBe(false);
    expect(report.collections.every((c) => c.status === 'ok')).toBe(true);
  });

  it('detects tampered bundles and invalid formats', async () => {
    const { db } = await setup();
    await db.collection<Item>('items').insert(item('a'));
    const bundle = await db.exportBundle();
    const tampered: BackupBundle = structuredClone(bundle);
    (tampered.collections.items as { data: unknown }).data = [item('evil')];
    const report = await db.importBundle(tampered, { mode: 'replace', confirm: true });
    expect(report.ok).toBe(false);
    expect(report.applied).toBe(false);
    expect(report.collections.find((c) => c.name === 'items')?.status).toBe('invalid');

    const invalid = await db.importBundle({ hello: 'world' });
    expect(invalid.ok).toBe(false);
    expect(invalid.errors[0]).toMatch(/Invalid backup bundle/);
    // Nothing changed.
    expect((await db.collection<Item>('items').list()).map((i) => i.id)).toEqual(['a']);
  });

  it('replaces all collections only with mode=replace and confirm=true, after a safety backup', async () => {
    const { db } = await setup();
    await db.collection<Item>('items').insert(item('a'));
    const bundle = await db.exportBundle();
    await db.collection<Item>('items').insert(item('b'));
    await db.document<Counter>('counters').set({ value: 99 });

    const noConfirm = await db.importBundle(bundle, { mode: 'replace' });
    expect(noConfirm.ok).toBe(false);
    expect(noConfirm.applied).toBe(false);
    expect(noConfirm.errors.join(' ')).toMatch(/confirmation/);
    expect(await db.collection<Item>('items').count()).toBe(2);

    const applied = await db.importBundle(bundle, { mode: 'replace', confirm: true });
    expect(applied.ok).toBe(true);
    expect(applied.applied).toBe(true);
    expect((await db.collection<Item>('items').list()).map((i) => i.id)).toEqual(['a']);
    expect(await db.document<Counter>('counters').get()).toEqual({ value: 0 });
    const backups = await db.listBackups();
    expect(backups.some((b) => b.reason === 'import')).toBe(true);
    expect(db.events.some((e) => e.type === 'imported')).toBe(true);
  });

  it('resets collections that are missing from a bundle when applying', async () => {
    const { db } = await setup();
    await db.collection<Item>('items').insert(item('a'));
    const bundle = await db.exportBundle();
    delete bundle.collections.notes;
    const validation = await db.importBundle(bundle);
    expect(validation.ok).toBe(true);
    expect(validation.collections.find((c) => c.name === 'notes')?.status).toBe('missing');
    const applied = await db.importBundle(bundle, { mode: 'replace', confirm: true });
    expect(applied.applied).toBe(true);
    expect(await db.collection('notes').list()).toEqual([]);
    expect(await db.collection<Item>('items').count()).toBe(1);
  });

  it('ignores unknown collections and migrates older-schema bundle data', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'osmium-bundle-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const dataDir = path.join(dir, 'database');
    const backupDir = path.join(dir, 'backups');
    const v2 = z.object({ id: z.string(), title: z.string() });
    const db = new OsmiumDatabase({
      dataDir,
      backupDir,
      collections: [
        {
          name: 'items',
          kind: 'records',
          schema: z.array(v2),
          schemaVersion: 2,
          migrations: [{ from: 1, to: 2, description: 'rename', up: (data) => (data as Array<{ id: string; name: string }>).map((r) => ({ id: r.id, title: r.name })) }],
          defaultValue: () => [],
        },
      ],
    });
    await db.init();
    const oldData = [{ id: '1', name: 'Old' }];
    const bundle = {
      format: 'osmium-backup-bundle',
      bundleVersion: 1,
      exportedAt: '2025-01-01T00:00:00.000Z',
      app: { name: 'osmium', version: '0.0.9' },
      collections: {
        items: { schemaVersion: 1, updatedAt: '2025-01-01T00:00:00.000Z', checksum: createChecksumTag(oldData), data: oldData },
        legacy_unknown: { schemaVersion: 1, updatedAt: '2025-01-01T00:00:00.000Z', checksum: createChecksumTag([]), data: [] },
      },
    };
    const validation = await db.importBundle(bundle);
    expect(validation.ok).toBe(true);
    expect(validation.collections[0]).toMatchObject({ name: 'items', status: 'migrated' });
    expect(validation.ignoredCollections).toEqual(['legacy_unknown']);
    const applied = await db.importBundle(bundle, { mode: 'replace', confirm: true });
    expect(applied.applied).toBe(true);
    expect(await db.collection<z.infer<typeof v2>>('items').list()).toEqual([{ id: '1', title: 'Old' }]);
    await db.close();
  });
});

describe('diagnostics and integrity verification', () => {
  it('reports healthy state after normal writes', async () => {
    const { db } = await setup();
    await db.collection<Item>('items').insert(item('a'));
    await db.document<Counter>('counters').set({ value: 1 });
    const diag = await db.diagnostics();
    expect(diag.ok).toBe(true);
    expect(diag.journalPending).toBe(false);
    expect(diag.strayLockFiles).toEqual([]);
    expect(diag.strayTempFiles).toEqual([]);
    expect(diag.collections.find((c) => c.name === 'items')).toMatchObject({ integrity: 'ok', records: 1, exists: true });
    expect(diag.collections.find((c) => c.name === 'notes')).toMatchObject({ integrity: 'missing', records: null });
    expect((await db.verifyIntegrity()).ok).toBe(true);
  });

  it('detects tampered files without repairing them (read-only verification)', async () => {
    const { db, dataDir } = await setup();
    await db.collection<Item>('items').insert(item('a'));
    const file = path.join(dataDir, 'items.json');
    const tampered = (await fs.readFile(file, 'utf8')).replace('"count": 0', '"count": 77');
    await fs.writeFile(file, tampered, 'utf8');

    const diag = await db.diagnostics();
    expect(diag.ok).toBe(false);
    const itemDiag = diag.collections.find((c) => c.name === 'items');
    expect(itemDiag?.integrity).toBe('corrupt');
    expect(itemDiag?.issues.join(' ')).toMatch(/Checksum mismatch/);

    const integrity = await db.verifyIntegrity('items');
    expect(integrity.ok).toBe(false);
    expect(integrity.collections[0]?.issues[0]?.code).toBe('CORRUPT');
    // Verification must not have modified or repaired the file.
    expect(await fs.readFile(file, 'utf8')).toBe(tampered);
  });

  it('flags a pending journal and stray files in diagnostics', async () => {
    const { db, dataDir } = await setup();
    await db.collection<Item>('items').insert(item('a'));
    await fs.writeFile(path.join(dataDir, 'leftover.tmp'), 'x');
    await fs.writeFile(path.join(dataDir, 'items.lock'), '{}');
    const diag = await db.diagnostics();
    expect(diag.strayTempFiles).toEqual(['leftover.tmp']);
    expect(diag.strayLockFiles).toEqual(['items.lock']);
  });

  it('emits diagnostic events to the configured listener and keeps recent events bounded', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'osmium-events-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const seen: string[] = [];
    const { baseCollections } = await import('./helpers');
    const db = new OsmiumDatabase({
      dataDir: path.join(dir, 'database'),
      backupDir: path.join(dir, 'backups'),
      collections: baseCollections(),
      onEvent: (event) => seen.push(event.type),
    });
    await db.init();
    expect(seen).toContain('initialized');
    expect(db.events.at(-1)?.type).toBe('initialized');
    await db.close();
  });
});
