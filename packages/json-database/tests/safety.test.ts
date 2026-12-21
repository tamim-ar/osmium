import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireFileLock, OsmiumDatabase, pathExists, sha256Hex, type DatabaseOptions } from '../src';
import { baseCollections, createDb, envelopeText, item, type Item } from './helpers';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function setup(overrides: Partial<DatabaseOptions> = {}) {
  const ctx = await createDb(overrides);
  cleanups.push(ctx.cleanup);
  return ctx;
}

describe('corruption recovery', () => {
  it('restores the latest valid backup when the data file is corrupted and quarantines the bad file', async () => {
    const { db, dataDir } = await setup({ backupPolicy: { minIntervalMs: 3_600_000 } });
    const items = db.collection<Item>('items');
    await items.insert(item('a'));
    await items.insert(item('b'));
    await db.createBackup(); // snapshot containing a and b
    await items.insert(item('c')); // routine backup skipped (interval)

    // Corrupt the file behind the engine's back (size differs so cache is invalidated).
    await fs.writeFile(path.join(dataDir, 'items.json'), '{"format": "osmium-json-db", "data": [ truncated', 'utf8');

    const recovered = await items.list();
    expect(recovered.map((i) => i.id)).toEqual(['a', 'b']);

    const events = db.events.map((e) => e.type);
    expect(events).toContain('quarantined');
    expect(events).toContain('recovered_from_backup');
    const corruptFiles = await fs.readdir(path.join(dataDir, '.corrupt'));
    expect(corruptFiles.some((name) => name.startsWith('items-'))).toBe(true);
    expect((await db.verifyIntegrity('items')).ok).toBe(true);
  });

  it('detects checksum tampering even when the JSON is valid', async () => {
    const { db, dataDir } = await setup({ backupPolicy: { minIntervalMs: 3_600_000 } });
    const items = db.collection<Item>('items');
    await items.insert(item('a'));
    await db.createBackup();
    const tampered = envelopeText([item('evil')], 1, `sha256:${'0'.repeat(64)}`);
    await fs.writeFile(path.join(dataDir, 'items.json'), tampered, 'utf8');
    const result = await items.list();
    expect(result.map((i) => i.id)).toEqual(['a']);
    expect(db.events.some((e) => e.type === 'recovered_from_backup')).toBe(true);
  });

  it('recovers when stored data fails schema validation', async () => {
    const { db, dataDir } = await setup({ backupPolicy: { minIntervalMs: 3_600_000 } });
    const items = db.collection<Item>('items');
    await items.insert(item('a'));
    await db.createBackup();
    // Valid checksum, invalid schema (name too short).
    await fs.writeFile(path.join(dataDir, 'items.json'), envelopeText([{ id: 'x', name: '', group: 'a', count: 0, tags: [] }]), 'utf8');
    expect((await items.list()).map((i) => i.id)).toEqual(['a']);
  });

  it('resets to defaults when corrupted data has no valid backup and records an incident', async () => {
    const { db, dataDir } = await setup();
    await fs.writeFile(path.join(dataDir, 'items.json'), '{ this is not json', 'utf8');
    const result = await db.collection<Item>('items').list();
    expect(result).toEqual([]);
    expect(db.recoveryIncidents).toBe(1);
    expect(db.events.some((e) => e.type === 'corruption_reset' && e.severity === 'error')).toBe(true);
    const corruptFiles = await fs.readdir(path.join(dataDir, '.corrupt'));
    expect(corruptFiles).toHaveLength(1);
    const quarantined = await fs.readFile(path.join(dataDir, '.corrupt', corruptFiles[0] as string), 'utf8');
    expect(quarantined).toBe('{ this is not json');
    // The engine can continue writing after the reset.
    await db.collection<Item>('items').insert(item('fresh'));
    expect((await db.collection<Item>('items').list()).map((i) => i.id)).toEqual(['fresh']);
  });

  it('skips corrupt backups and uses the next valid one', async () => {
    const { db, dataDir, backupDir } = await setup({ backupPolicy: { minIntervalMs: 3_600_000 }, clock: (() => { let t = Date.parse('2026-02-01T00:00:00Z'); return () => new Date((t += 1000)); })() });
    const items = db.collection<Item>('items');
    await items.insert(item('a'));
    await db.createBackup();
    await items.insert(item('b'));
    await db.createBackup();
    // Corrupt the newest backup on disk, then corrupt the live file.
    const backupFiles = (await fs.readdir(path.join(backupDir, 'items'))).sort();
    expect(backupFiles.length).toBe(2);
    await fs.writeFile(path.join(backupDir, 'items', backupFiles[1] as string), 'garbage', 'utf8');
    await fs.writeFile(path.join(dataDir, 'items.json'), 'garbage!', 'utf8');
    expect((await items.list()).map((i) => i.id)).toEqual(['a']);
  });

  it('refuses to touch data written by a newer schema version', async () => {
    const { dataDir, backupDir, cleanup } = await setup();
    const future = envelopeText([item('future')], 9);
    await fs.writeFile(path.join(dataDir, 'items.json'), future, 'utf8');
    const db2 = new OsmiumDatabase({ dataDir, backupDir, collections: baseCollections() });
    await db2.init();
    await expect(db2.collection<Item>('items').list()).rejects.toMatchObject({ code: 'DATABASE_SCHEMA_TOO_NEW' });
    expect(await fs.readFile(path.join(dataDir, 'items.json'), 'utf8')).toBe(future);
    expect((await db2.verifyIntegrity('items')).ok).toBe(false);
    await db2.close();
    await cleanup();
  });
});

describe('file locking', () => {
  it('steals stale locks from dead processes and expired heartbeats', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'osmium-lock-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const lockPath = path.join(dir, 'test.lock');

    // Dead owner on the same host.
    await fs.writeFile(lockPath, JSON.stringify({ pid: 4242, token: 'dead', hostname: os.hostname(), acquiredAt: Date.now() }));
    const handle1 = await acquireFileLock(lockPath, { timeoutMs: 1000, staleMs: 60_000, isPidAlive: () => false });
    expect(JSON.parse(await fs.readFile(lockPath, 'utf8')).token).toBe(handle1.token);
    await handle1.release();
    expect(await pathExists(lockPath)).toBe(false);

    // Alive owner but expired heartbeat (stale mtime).
    await fs.writeFile(lockPath, JSON.stringify({ pid: 1, token: 'old', hostname: os.hostname(), acquiredAt: Date.now() - 120_000 }));
    const past = new Date(Date.now() - 120_000);
    await fs.utimes(lockPath, past, past);
    const handle2 = await acquireFileLock(lockPath, { timeoutMs: 1000, staleMs: 30_000, isPidAlive: () => true });
    expect(handle2.token).not.toBe('old');
    await handle2.release();
  });

  it('times out with DATABASE_LOCK_TIMEOUT while a live lock is held', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'osmium-lock-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const lockPath = path.join(dir, 'test.lock');
    const handle = await acquireFileLock(lockPath, { timeoutMs: 1000, staleMs: 60_000 });
    const started = Date.now();
    await expect(acquireFileLock(lockPath, { timeoutMs: 150, staleMs: 60_000, pollMinMs: 10, pollMaxMs: 20 })).rejects.toMatchObject({
      code: 'DATABASE_LOCK_TIMEOUT',
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(130);
    await handle.release();
    // Once released the lock can be acquired again.
    const again = await acquireFileLock(lockPath, { timeoutMs: 500, staleMs: 60_000 });
    await again.release();
  });

  it('never deletes a lock file owned by another holder on release', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'osmium-lock-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const lockPath = path.join(dir, 'test.lock');
    const handle = await acquireFileLock(lockPath, { timeoutMs: 500, staleMs: 60_000 });
    await fs.writeFile(lockPath, JSON.stringify({ pid: 1, token: 'someone-else', hostname: 'x', acquiredAt: Date.now() }));
    await handle.release();
    expect(await pathExists(lockPath)).toBe(true);
  });

  it('blocks database writes while a live lock file exists and proceeds after release', async () => {
    const { db, dataDir } = await setup({ lockTimeoutMs: 250 });
    const lockPath = path.join(dataDir, 'items.lock');
    await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, token: 'external', hostname: os.hostname(), acquiredAt: Date.now() }));
    await expect(db.collection<Item>('items').insert(item('blocked'))).rejects.toMatchObject({ code: 'DATABASE_LOCK_TIMEOUT' });
    await fs.unlink(lockPath);
    await db.collection<Item>('items').insert(item('allowed'));
    expect((await db.collection<Item>('items').list()).map((i) => i.id)).toEqual(['allowed']);
  });
});

describe('transaction journal and rollback', () => {
  it('rolls back a partially committed transaction on next initialization', async () => {
    const { db, dataDir, backupDir } = await setup();
    await db.collection<Item>('items').insert(item('a'));
    const itemsPath = path.join(dataDir, 'items.json');
    const originalContent = await fs.readFile(itemsPath, 'utf8');

    // Simulate: new content for items.json was already renamed, then the process crashed.
    const newContent = envelopeText([item('b')]);
    await fs.writeFile(itemsPath, newContent, 'utf8');
    const txId = 'deadbeef';
    await fs.writeFile(path.join(dataDir, `counters.${txId}.tmp`), 'partial-temp');
    await fs.writeFile(
      path.join(dataDir, '.journal.json'),
      JSON.stringify({
        format: 'osmium-json-db-journal',
        txId,
        startedAt: new Date().toISOString(),
        entries: [
          { collection: 'items', newSha256: sha256Hex(newContent), previousExists: true, previousContent: originalContent },
          { collection: 'counters', newSha256: '0'.repeat(64), previousExists: true, previousContent: '{"old":true}' },
        ],
      }),
    );

    const recovered = new OsmiumDatabase({ dataDir, backupDir, collections: baseCollections() });
    const report = await recovered.init();
    expect(report.journalRecovered).toBe(true);
    expect((await recovered.collection<Item>('items').list()).map((i) => i.id)).toEqual(['a']);
    expect(await fs.readFile(itemsPath, 'utf8')).toBe(originalContent);
    expect(await pathExists(path.join(dataDir, '.journal.json'))).toBe(false);
    expect(await pathExists(path.join(dataDir, `counters.${txId}.tmp`))).toBe(false);
    expect(recovered.events.some((e) => e.type === 'journal_recovered')).toBe(true);
    // counters.json was never renamed, so it stays untouched (missing).
    expect(await recovered.document<{ value: number }>('counters').get()).toEqual({ value: 0 });
    await recovered.close();
  });

  it('deletes a newly created file during rollback when it had no previous version', async () => {
    const { db, dataDir, backupDir } = await setup();
    const notesPath = path.join(dataDir, 'notes.json');
    const newContent = envelopeText([{ id: 'n1', text: 'new' }]);
    await fs.writeFile(notesPath, newContent, 'utf8');
    await fs.writeFile(
      path.join(dataDir, '.journal.json'),
      JSON.stringify({
        format: 'osmium-json-db-journal',
        txId: 'tx-new-file',
        startedAt: new Date().toISOString(),
        entries: [{ collection: 'notes', newSha256: sha256Hex(newContent), previousExists: false, previousContent: null }],
      }),
    );
    const recovered = new OsmiumDatabase({ dataDir, backupDir, collections: baseCollections() });
    const report = await recovered.init();
    expect(report.journalRecovered).toBe(true);
    expect(await pathExists(notesPath)).toBe(false);
    await db.close();
    await recovered.close();
  });

  it('quarantines an unreadable journal instead of failing startup', async () => {
    const { dataDir, backupDir, cleanup } = await setup();
    await fs.writeFile(path.join(dataDir, '.journal.json'), '{{{ not json');
    const recovered = new OsmiumDatabase({ dataDir, backupDir, collections: baseCollections() });
    const report = await recovered.init();
    expect(report.journalRecovered).toBe(false);
    expect(await pathExists(path.join(dataDir, '.journal.json'))).toBe(false);
    const corrupt = await fs.readdir(path.join(dataDir, '.corrupt'));
    expect(corrupt.some((name) => name.startsWith('journal-'))).toBe(true);
    await recovered.close();
    await cleanup();
  });
});
