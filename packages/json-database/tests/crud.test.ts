import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseError, OsmiumDatabase, isDatabaseError } from '../src';
import { baseCollections, createDb, item, type Counter, type Item } from './helpers';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function setup() {
  const ctx = await createDb();
  cleanups.push(ctx.cleanup);
  return ctx;
}

describe('OsmiumDatabase CRUD', () => {
  it('initializes the storage layout and reports diagnostics', async () => {
    const { db, dataDir, backupDir } = await setup();
    const diag = await db.diagnostics();
    expect(diag.ok).toBe(true);
    expect(diag.dataDir).toBe(path.resolve(dataDir));
    expect(diag.backupDir).toBe(path.resolve(backupDir));
    expect(diag.collections.map((c) => c.name).sort()).toEqual(['counters', 'items', 'notes']);
    expect(diag.collections.find((c) => c.name === 'items')?.integrity).toBe('missing');
    expect(await fs.stat(dataDir)).toBeTruthy();
  });

  it('supports insert, get, list, update, upsert, remove and replaceAll', async () => {
    const { db } = await setup();
    const items = db.collection<Item>('items');

    await items.insert(item('1', { name: 'Alpha', group: 'a' }));
    await items.insert(item('2', { name: 'Beta', group: 'b' }));
    await expect(items.insert(item('1'))).rejects.toMatchObject({ code: 'DATABASE_CONFLICT' });

    expect((await items.list()).map((i) => i.id)).toEqual(['1', '2']);
    expect((await items.get('2'))?.name).toBe('Beta');
    expect(await items.count()).toBe(2);
    expect(await items.count((i) => i.group === 'a')).toBe(1);

    const updated = await items.update('1', { count: 5 });
    expect(updated).toMatchObject({ id: '1', name: 'Alpha', count: 5 });
    const updatedFn = await items.update('1', (current) => ({ ...current, tags: [...current.tags, 'edited'] }));
    expect(updatedFn.tags).toEqual(['edited']);

    await items.upsert(item('2', { name: 'Beta 2' }));
    await items.upsert(item('3', { name: 'Gamma' }));
    expect(await items.count()).toBe(3);

    expect(await items.remove('3')).toBe(true);
    expect(await items.remove('missing')).toBe(false);

    await items.insertMany([item('4'), item('5')]);
    const removed = await items.removeWhere((i) => i.group === 'a' && ['4', '5'].includes(i.id));
    expect(removed.map((r) => r.id).sort()).toEqual(['4', '5']);

    await items.replaceAll([item('x'), item('y')]);
    expect((await items.list()).map((i) => i.id)).toEqual(['x', 'y']);
  });

  it('returns defensive copies so callers cannot mutate stored state', async () => {
    const { db } = await setup();
    const items = db.collection<Item>('items');
    await items.insert(item('1'));
    const list = await items.list();
    list[0]!.name = 'mutated';
    list.push(item('2'));
    expect((await items.list()).map((i) => i.name)).toEqual(['Item 1']);
  });

  it('supports singleton documents', async () => {
    const { db } = await setup();
    const counters = db.document<Counter>('counters');
    expect(await counters.get()).toEqual({ value: 0 });
    await counters.set({ value: 3 });
    expect(await counters.get()).toEqual({ value: 3 });
    await counters.update((current) => ({ value: current.value + 4 }));
    expect(await counters.get()).toEqual({ value: 7 });
  });

  it('rejects invalid records without writing to disk', async () => {
    const { db, dataDir } = await setup();
    const items = db.collection<Item>('items');
    await items.insert(item('1'));
    const before = await fs.readFile(path.join(dataDir, 'items.json'), 'utf8');

    await expect(items.insert(item('bad', { name: '' }))).rejects.toSatisfy((error: unknown) => isDatabaseError(error) && error.code === 'DATABASE_VALIDATION_FAILED');
    await expect(items.update('1', { count: 'not-a-number' as unknown as number })).rejects.toMatchObject({ code: 'DATABASE_VALIDATION_FAILED' });

    const after = await fs.readFile(path.join(dataDir, 'items.json'), 'utf8');
    expect(after).toBe(before);
    expect((await items.list()).map((i) => i.id)).toEqual(['1']);
  });

  it('rejects unknown collections and wrong facades', async () => {
    const { db } = await setup();
    expect(() => db.collection('nope')).toThrowError(DatabaseError);
    expect(() => (db.collection as (n: string) => unknown)('counters')).toThrowError(/document collection/);
    expect(() => (db.document as (n: string) => unknown)('items')).toThrowError(/records collection/);
  });

  it('writes a checksummed envelope with no temp or lock files left behind', async () => {
    const { db, dataDir } = await setup();
    await db.collection<Item>('items').insert(item('1'));
    const files = await fs.readdir(dataDir);
    expect(files.filter((f) => f.endsWith('.tmp') || f.endsWith('.lock') || f === '.journal.json')).toEqual([]);
    const raw = await fs.readFile(path.join(dataDir, 'items.json'), 'utf8');
    const parsed = JSON.parse(raw) as { format: string; schemaVersion: number; checksum: string; data: Item[] };
    expect(parsed.format).toBe('osmium-json-db');
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.checksum).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(parsed.data).toHaveLength(1);
  });

  it('supports configured in-memory indexes for findBy', async () => {
    const { db } = await setup();
    const items = db.collection<Item>('items');
    await items.insertMany([item('1', { group: 'a' }), item('2', { group: 'b' }), item('3', { group: 'a' })]);
    expect((await items.findBy('group', 'a')).map((i) => i.id).sort()).toEqual(['1', '3']);
    expect(db.getIndexStats('items')).toEqual([{ field: 'group', buckets: 2, entries: 3 }]);
    await items.update('2', { group: 'a' });
    expect((await items.findBy('group', 'a')).map((i) => i.id).sort()).toEqual(['1', '2', '3']);
    // Non-indexed fields fall back to a scan.
    const notes = db.collection<{ id: string; text: string }>('notes');
    await notes.insertMany([{ id: 'n1', text: 'x' }, { id: 'n2', text: 'y' }]);
    expect((await notes.findBy('text', 'y')).map((n) => n.id)).toEqual(['n2']);
  });
});

describe('concurrency', () => {
  it('serializes concurrent writes in one process without losing records', async () => {
    const { db } = await setup();
    const items = db.collection<Item>('items');
    await Promise.all(Array.from({ length: 40 }, (_, i) => items.insert(item(`i-${i}`, { count: i }))));
    const all = await items.list();
    expect(all).toHaveLength(40);
    expect(new Set(all.map((i) => i.id)).size).toBe(40);
  });

  it('serializes writes across two database instances via file locks', async () => {
    const { db: dbA, dataDir, backupDir } = await setup();
    const dbB = new OsmiumDatabase({ dataDir, backupDir, collections: baseCollections(), lockTimeoutMs: 20_000 });
    await dbB.init();
    await dbA.document<Counter>('counters').set({ value: 0 });

    const increment = (db: OsmiumDatabase) =>
      db.transaction(['counters'], (tx) => {
        const doc = tx.document<Counter>('counters');
        const current = doc.get();
        doc.set({ value: current.value + 1 });
      });

    const ops = Array.from({ length: 30 }, (_, i) => increment(i % 2 === 0 ? dbA : dbB));
    await Promise.all(ops);
    expect((await dbA.document<Counter>('counters').get()).value).toBe(30);
    expect((await dbB.document<Counter>('counters').get()).value).toBe(30);
    await dbB.close();
  });

  it('runs multi-collection transactions atomically', async () => {
    const { db } = await setup();
    await db.collection<Item>('items').insert(item('1'));
    const result = await db.transaction(['items', 'counters'], (tx) => {
      tx.collection<Item>('items').insert(item('2'));
      const counters = tx.document<Counter>('counters');
      counters.set({ value: counters.get().value + 10 });
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(await db.collection<Item>('items').count()).toBe(2);
    expect(await db.document<Counter>('counters').get()).toEqual({ value: 10 });
    // Read-only transactions do not write files.
    const beforeStats = await db.diagnostics();
    await db.transaction(['counters'], (tx) => tx.document<Counter>('counters').get());
    const afterStats = await db.diagnostics();
    expect(afterStats.collections.find((c) => c.name === 'counters')?.sizeBytes).toBe(beforeStats.collections.find((c) => c.name === 'counters')?.sizeBytes);
  });

  it('leaves all collections unchanged when a transaction throws or fails validation', async () => {
    const { db } = await setup();
    await db.collection<Item>('items').insert(item('1'));
    await db.document<Counter>('counters').set({ value: 1 });

    await expect(
      db.transaction(['items', 'counters'], (tx) => {
        tx.collection<Item>('items').insert(item('2'));
        tx.document<Counter>('counters').set({ value: 99 });
        throw new Error('user aborted');
      }),
    ).rejects.toThrow('user aborted');

    await expect(
      db.transaction(['items', 'counters'], (tx) => {
        tx.collection<Item>('items').insert(item('3'));
        tx.document<Counter>('counters').set({ value: 42 });
        tx.collection<Item>('items').insert(item('bad', { name: '' }));
      }),
    ).rejects.toMatchObject({ code: 'DATABASE_VALIDATION_FAILED' });

    expect((await db.collection<Item>('items').list()).map((i) => i.id)).toEqual(['1']);
    expect(await db.document<Counter>('counters').get()).toEqual({ value: 1 });
    expect((await db.verifyIntegrity()).ok).toBe(true);
  });

  it('rejects use of a transaction after it has finished', async () => {
    const { db } = await setup();
    let leaked: { getAll(): unknown[] } | null = null;
    await db.transaction(['items'], (tx) => {
      leaked = tx.collection<Item>('items');
    });
    expect(() => leaked?.getAll()).toThrowError(/already finished/);
  });
});
