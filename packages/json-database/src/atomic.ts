import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sleep } from './sleep';

export function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

export async function statIfExists(target: string): Promise<{ size: number; mtimeMs: number; isFile: boolean } | null> {
  try {
    const stat = await fs.stat(target);
    return { size: stat.size, mtimeMs: stat.mtimeMs, isFile: stat.isFile() };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function readTextIfExists(target: string): Promise<string | null> {
  try {
    return await fs.readFile(target, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function safeUnlink(target: string): Promise<void> {
  try {
    await fs.unlink(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function listDirSafe(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY', 'EAGAIN']);

/**
 * Rename with retries for transient Windows filesystem errors (antivirus scanners, indexers).
 * `fs.rename` uses MoveFileEx(MOVEFILE_REPLACE_EXISTING) on Windows, so replacing is atomic.
 */
export async function renameWithRetry(from: string, to: string, attempts = 10): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!TRANSIENT_RENAME_CODES.has(code) || attempt === attempts - 1) break;
      await sleep(Math.min(400, 10 * 2 ** attempt) + Math.floor(Math.random() * 10));
    }
  }
  throw lastError;
}

/**
 * Atomically write a file: write a unique temp file in the same directory, fsync it,
 * then rename it over the destination. Readers never observe a partially written file.
 */
export async function atomicWriteFile(target: string, content: string | Buffer, options: { fsyncDir?: boolean } = {}): Promise<void> {
  const dir = path.dirname(target);
  await fs.mkdir(dir, { recursive: true });
  const tempPath = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(tempPath, 'wx');
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = null;
    await renameWithRetry(tempPath, target);
    if (options.fsyncDir !== false && process.platform !== 'win32') {
      try {
        const dirHandle = await fs.open(dir, 'r');
        try {
          await dirHandle.sync();
        } finally {
          await dirHandle.close();
        }
      } catch {
        // Directory fsync is best-effort and unsupported on some filesystems.
      }
    }
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        /* ignore */
      }
    }
    try {
      await fs.unlink(tempPath);
    } catch {
      /* ignore cleanup failure */
    }
    throw error;
  }
}

/** Write a temp file (exclusive create) and fsync it. Used by the transaction journal writer. */
export async function writeTempFile(tempPath: string, content: string | Buffer): Promise<void> {
  await fs.mkdir(path.dirname(tempPath), { recursive: true });
  const handle = await fs.open(tempPath, 'wx');
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function copyFileAtomic(source: string, target: string): Promise<void> {
  const buffer = await fs.readFile(source);
  await atomicWriteFile(target, buffer);
}

export function randomToken(bytes = 8): string {
  return randomBytes(bytes).toString('hex');
}
