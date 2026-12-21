import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { OsmiumDatabase, type CollectionDefinition, type DatabaseOptions } from '../src';

export const ItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  group: z.string().default('default'),
  count: z.number().int().default(0),
  tags: z.array(z.string()).default([]),
});
export type Item = z.infer<typeof ItemSchema>;

export const CounterSchema = z.object({ value: z.number().int() });
export type Counter = z.infer<typeof CounterSchema>;

export const NoteSchema = z.object({ text: z.string() });
export type Note = z.infer<typeof NoteSchema>;

export function item(id: string, overrides: Partial<Item> = {}): Item {
  return { id, name: `Item ${id}`, group: 'a', count: 0, tags: [], ...overrides };
}

export function baseCollections(): CollectionDefinition<any>[] {
  return [
    {
      name: 'items',
      kind: 'records',
      schema: z.array(ItemSchema),
      schemaVersion: 1,
      indexes: ['group'],
      defaultValue: () => [],
      description: 'Test items',
    },
    {
      name: 'counters',
      kind: 'document',
      schema: CounterSchema,
      schemaVersion: 1,
      defaultValue: () => ({ value: 0 }),
    },
    {
      name: 'notes',
      kind: 'records',
      schema: z.array(NoteSchema.extend({ id: z.string() })),
      schemaVersion: 1,
      defaultValue: () => [],
    },
  ];
}

export async function makeTempDir(prefix = 'osmium-db-'): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function createDb(overrides: Partial<DatabaseOptions> = {}): Promise<{ db: OsmiumDatabase; dir: string; dataDir: string; backupDir: string; cleanup: () => Promise<void> }> {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, 'database');
  const backupDir = path.join(dir, 'backups');
  const db = new OsmiumDatabase({ dataDir, backupDir, collections: baseCollections(), ...overrides });
  await db.init();
  return {
    db,
    dir,
    dataDir,
    backupDir,
    cleanup: async () => {
      await db.close();
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

/** Clock that advances by one second on each call (deterministic backup order). */
export function stepClock(startIso = '2026-01-01T00:00:00.000Z'): () => Date {
  let current = Date.parse(startIso);
  return () => {
    current += 1000;
    return new Date(current);
  };
}

export function envelopeText(data: unknown, schemaVersion = 1, checksumOverride?: string): string {
  const checksum = checksumOverride ?? `sha256:${require('node:crypto').createHash('sha256').update(JSON.stringify(data)).digest('hex')}`;
  return `${JSON.stringify(
    { format: 'osmium-json-db', schemaVersion, updatedAt: '2026-01-01T00:00:00.000Z', checksum, data },
    null,
    2,
  )}\n`;
}
