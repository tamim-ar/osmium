import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseError } from './errors';
import { sleep } from './sleep';

/**
 * In-process FIFO mutex. Serializes async operations inside a single Node.js process.
 * Combined with `acquireFileLock` this gives safe behavior both within and across processes.
 */
export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();
  private locked = false;

  get isLocked(): boolean {
    return this.locked;
  }

  async acquire(): Promise<() => void> {
    let releaseCurrent!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const previous = this.tail;
    this.tail = previous.then(() => hold);
    await previous;
    this.locked = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.locked = false;
      releaseCurrent();
    };
  }

  async runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export interface LockHandle {
  lockPath: string;
  token: string;
  release(): Promise<void>;
}

export interface FileLockOptions {
  /** Maximum time to wait for the lock before throwing DATABASE_LOCK_TIMEOUT. */
  timeoutMs?: number;
  /** A lock older than this (no heartbeat) is considered abandoned and may be stolen. */
  staleMs?: number;
  pollMinMs?: number;
  pollMaxMs?: number;
  /** Injectable clock (ms) for tests. */
  now?: () => number;
  /** Injectable liveness check for tests. */
  isPidAlive?: (pid: number) => boolean;
}

interface LockPayload {
  pid: number;
  token: string;
  hostname: string;
  acquiredAt: number;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Cross-process advisory lock backed by an exclusive lock file (`O_EXCL` / `wx`).
 *
 * - The lock file contains the owner pid, hostname, token and acquisition timestamp.
 * - A periodic heartbeat refreshes the file mtime so long transactions are not stolen.
 * - Locks from dead local processes or with expired heartbeats are considered stale and
 *   safely stolen by re-attempting the exclusive create.
 */
export async function acquireFileLock(lockPath: string, options: FileLockOptions = {}): Promise<LockHandle> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const staleMs = options.staleMs ?? 60_000;
  const pollMinMs = options.pollMinMs ?? 15;
  const pollMaxMs = options.pollMaxMs ?? 60;
  const now = options.now ?? (() => Date.now());
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const hostname = os.hostname();
  const token = randomBytes(8).toString('hex');
  const startedAt = now();
  const deadline = startedAt + timeoutMs;

  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  for (;;) {
    try {
      const handle = await fs.open(lockPath, 'wx');
      try {
        const payload: LockPayload = { pid: process.pid, token, hostname, acquiredAt: now() };
        await handle.writeFile(JSON.stringify(payload));
      } finally {
        await handle.close();
      }
      return createHandle(lockPath, token, staleMs);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw new DatabaseError('DATABASE_IO_ERROR', `Unable to create lock file ${lockPath}: ${(error as Error).message}`, { cause: error });
      }
    }

    // Lock exists: inspect whether it is stale.
    let stale = false;
    try {
      const raw = await fs.readFile(lockPath, 'utf8');
      let payload: Partial<LockPayload> | null = null;
      try {
        payload = JSON.parse(raw) as Partial<LockPayload>;
      } catch {
        payload = null;
      }
      if (!payload || typeof payload.pid !== 'number' || typeof payload.token !== 'string') {
        // Unreadable/partial lock file: only steal when it is old enough that no writer is mid-write.
        try {
          const stat = await fs.stat(lockPath);
          stale = now() - stat.mtimeMs > Math.min(2_000, staleMs);
        } catch {
          stale = false;
        }
      } else {
        // Heartbeats refresh the lock file mtime; mtime is therefore the authoritative
        // measure of how long a lock has been inactive.
        const heartbeatAge = await fs
          .stat(lockPath)
          .then((stat) => now() - stat.mtimeMs)
          .catch(() => 0);
        const deadOwner = payload.hostname === hostname && !isPidAlive(payload.pid);
        stale = deadOwner || heartbeatAge > staleMs;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        // Released between our attempt and inspection; retry immediately.
        continue;
      }
      stale = false;
    }

    if (stale) {
      try {
        await fs.unlink(lockPath);
      } catch {
        /* another contender already removed it */
      }
      continue;
    }

    if (now() >= deadline) {
      throw new DatabaseError('DATABASE_LOCK_TIMEOUT', `Timed out after ${timeoutMs}ms waiting for database lock ${path.basename(lockPath)}.`, {
        details: { lockPath, timeoutMs },
      });
    }
    const jitter = pollMinMs + Math.floor(Math.random() * Math.max(1, pollMaxMs - pollMinMs));
    await sleep(jitter);
  }
}

function createHandle(lockPath: string, token: string, staleMs: number): LockHandle {
  const intervalMs = Math.max(1_000, Math.floor(staleMs / 3));
  const heartbeat = setInterval(() => {
    const stamp = new Date();
    void fs.utimes(lockPath, stamp, stamp).catch(() => undefined);
  }, intervalMs);
  heartbeat.unref?.();

  let released = false;
  return {
    lockPath,
    token,
    async release(): Promise<void> {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      try {
        const raw = await fs.readFile(lockPath, 'utf8');
        const payload = JSON.parse(raw) as Partial<LockPayload>;
        if (payload.token !== token) return; // Never delete a lock owned by someone else.
        await fs.unlink(lockPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          try {
            await fs.unlink(lockPath);
          } catch {
            /* ignore */
          }
        }
      }
    },
  };
}
