import { Inject, Injectable, Logger, Module, type OnModuleDestroy } from '@nestjs/common';
import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { getPlatformAppDataDir } from '@osmium/config';
import { AppError, ErrorCodes, newId } from '@osmium/shared';
import type { SecretsList } from '@osmium/types';
import { RUNTIME_CONFIG, type RuntimeConfig } from '../runtime/runtime.config';
import { sha256Hex } from '@osmium/json-database';

const execFileAsync = promisify(execFile);

export type SecretBackendName = 'dpapi' | 'keychain' | 'secret-tool' | 'encrypted-file' | 'memory';

export interface SecretBackendInfo {
  name: SecretBackendName;
  description: string;
  secure: boolean;
}

interface StoredSecretFile {
  v: 1;
  key: string;
  backend: Exclude<SecretBackendName, 'memory'>;
  updatedAt: string;
  /** DPAPI: base64 ciphertext. Keychain/secret-tool: omitted (marker only). */
  data?: string;
  /** encrypted-file: AES-256-GCM fields (base64). */
  iv?: string;
  tag?: string;
}

const SECRET_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,120}$/;
const MAX_SECRET_BYTES = 64 * 1024;

/**
 * Credential storage abstraction.
 *
 * Backend selection (auto):
 *  - Windows: DPAPI (`ProtectedData`, CurrentUser scope) via PowerShell.
 *  - macOS: Keychain via `/usr/bin/security`.
 *  - Linux: Secret Service via `secret-tool` (libsecret).
 *  - Fallback: AES-256-GCM encrypted files with a random 256-bit master key stored
 *    outside the data directory (`Osmium/keys/secret.key`, or `OSMIUM_KEY_DIR`).
 *
 * Secret values are never written to the JSON database and never returned by the API.
 */
@Injectable()
export class SecretStoreService implements OnModuleDestroy {
  private readonly logger = new Logger('Secrets');
  private backend: SecretBackendInfo | null = null;
  private initPromise: Promise<void> | null = null;
  private readonly memory = new Map<string, string>();
  private masterKey: Buffer | null = null;

  constructor(@Inject(RUNTIME_CONFIG) private readonly runtime: RuntimeConfig) {}

  private get secretsDir(): string {
    return path.join(this.runtime.layout.settings, 'secrets');
  }

  private get keysDir(): string {
    const configured = this.runtime.env.OSMIUM_KEY_DIR?.trim();
    if (configured) return path.resolve(configured);
    const platform = process.platform;
    const base = path.dirname(getPlatformAppDataDir(platform, this.runtime.env));
    return path.join(base, 'keys');
  }

  async ensureReady(): Promise<void> {
    if (this.backend) return;
    if (!this.initPromise) {
      this.initPromise = this.detectBackend()
        .then((info) => {
          this.backend = info;
          this.logger.log(`Secret store backend: ${info.name} (${info.secure ? 'OS-protected' : 'not OS-protected'}).`);
        })
        .finally(() => {
          this.initPromise = null;
        });
    }
    await this.initPromise;
  }

  async onModuleDestroy(): Promise<void> {
    this.masterKey?.fill(0);
    this.masterKey = null;
    this.memory.clear();
  }

  private async detectBackend(): Promise<SecretBackendInfo> {
    const requested = (this.runtime.env.OSMIUM_SECRET_BACKEND ?? 'auto').trim().toLowerCase();
    if (requested === 'memory') return { name: 'memory', description: 'In-memory secret store (non-persistent; development and tests only).', secure: false };
    if (requested === 'encrypted' || requested === 'encrypted-file' || requested === 'file') {
      return { name: 'encrypted-file', description: 'AES-256-GCM encrypted files with a local master key (fallback).', secure: false };
    }
    if (requested === 'dpapi' || requested === 'keychain' || requested === 'secret-tool') {
      return this.backendInfoFor(requested);
    }
    if (process.platform === 'win32' && this.runtime.env.OSMIUM_DISABLE_DPAPI !== '1' && (await this.probeDpapi())) {
      return this.backendInfoFor('dpapi');
    }
    if (process.platform === 'darwin' && this.probeBinary('security', ['list-keychains'])) {
      return this.backendInfoFor('keychain');
    }
    if (process.platform === 'linux' && this.probeBinary('secret-tool', ['--help'])) {
      return this.backendInfoFor('secret-tool');
    }
    return { name: 'encrypted-file', description: 'AES-256-GCM encrypted files with a local master key (fallback).', secure: false };
  }

  private backendInfoFor(name: Exclude<SecretBackendName, 'memory' | 'encrypted-file'>): SecretBackendInfo {
    if (name === 'dpapi') return { name, description: 'Windows DPAPI (CurrentUser) credential protection.', secure: true };
    if (name === 'keychain') return { name, description: 'macOS Keychain generic password items.', secure: true };
    return { name, description: 'Linux Secret Service via secret-tool (libsecret).', secure: true };
  }

  private probeBinary(command: string, args: string[]): boolean {
    try {
      const result = spawnSync(command, args, { timeout: 5000, windowsHide: true, stdio: 'ignore' });
      return !result.error;
    } catch {
      return false;
    }
  }

  private async probeDpapi(): Promise<boolean> {
    try {
      await this.runPowerShell(
        "Add-Type -AssemblyName System.Security; $p=[Text.Encoding]::UTF8.GetBytes('probe'); $e=[Security.Cryptography.ProtectedData]::Protect($p,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); $d=[Security.Cryptography.ProtectedData]::Unprotect($e,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Text.Encoding]::UTF8.GetString($d))",
        {},
        10_000,
      );
      return true;
    } catch {
      return false;
    }
  }

  private async runPowerShell(script: string, extraEnv: Record<string, string>, timeoutMs = 20_000): Promise<string> {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      {
        env: { ...process.env, ...extraEnv },
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
    );
    return stdout;
  }

  private assertName(name: string): void {
    if (!SECRET_NAME_PATTERN.test(name)) {
      throw AppError.validation('Invalid secret name. Use 2–121 characters from letters, digits, dot, dash, underscore or colon.');
    }
  }

  private fileFor(name: string): string {
    return path.join(this.secretsDir, `${sha256Hex(name).slice(0, 40)}.json`);
  }

  async backendInfo(): Promise<SecretBackendInfo> {
    await this.ensureReady();
    return this.backend as SecretBackendInfo;
  }

  async set(name: string, value: string): Promise<void> {
    this.assertName(name);
    if (typeof value !== 'string' || value.length === 0) throw AppError.validation('Secret value must not be empty.');
    if (Buffer.byteLength(value, 'utf8') > MAX_SECRET_BYTES) throw AppError.validation('Secret value is too large (maximum 64 KB).');
    await this.ensureReady();
    const backend = this.backend as SecretBackendInfo;
    const updatedAt = new Date().toISOString();

    if (backend.name === 'memory') {
      this.memory.set(name, value);
      return;
    }

    await fs.mkdir(this.secretsDir, { recursive: true, mode: 0o700 });
    let record: StoredSecretFile;
    if (backend.name === 'dpapi') {
      const cipher = await this.dpapiProtect(value);
      record = { v: 1, key: name, backend: 'dpapi', updatedAt, data: cipher };
    } else if (backend.name === 'encrypted-file') {
      const key = await this.getMasterKey();
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      record = {
        v: 1,
        key: name,
        backend: 'encrypted-file',
        updatedAt,
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        data: encrypted.toString('base64'),
      };
    } else if (backend.name === 'keychain') {
      const result = spawnSync('security', ['add-generic-password', '-U', '-a', name, '-s', 'osmium', '-w', value], {
        timeout: 15_000,
        windowsHide: true,
      });
      if (result.error || result.status !== 0) {
        throw new AppError('macOS Keychain rejected the credential.', { code: ErrorCodes.SECRET_STORE_UNAVAILABLE, status: 503, details: { detail: result.stderr?.toString().slice(0, 300) } });
      }
      record = { v: 1, key: name, backend: 'keychain', updatedAt };
    } else {
      const result = spawnSync('secret-tool', ['store', '--label', `Osmium: ${name}`, 'service', 'osmium', 'key', name], {
        input: value,
        timeout: 15_000,
        windowsHide: true,
      });
      if (result.error || result.status !== 0) {
        throw new AppError('secret-tool rejected the credential.', { code: ErrorCodes.SECRET_STORE_UNAVAILABLE, status: 503, details: { detail: result.stderr?.toString().slice(0, 300) } });
      }
      record = { v: 1, key: name, backend: 'secret-tool', updatedAt };
    }
    const target = this.fileFor(name);
    const temp = `${target}.${newId().slice(0, 8)}.tmp`;
    await fs.writeFile(temp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temp, target);
  }

  async get(name: string): Promise<string | null> {
    this.assertName(name);
    await this.ensureReady();
    const backend = this.backend as SecretBackendInfo;
    if (backend.name === 'memory') return this.memory.get(name) ?? null;

    let raw: string;
    try {
      raw = await fs.readFile(this.fileFor(name), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new AppError('Unable to read the stored credential.', { code: ErrorCodes.SECRET_STORE_UNAVAILABLE, status: 503 });
    }
    let record: StoredSecretFile;
    try {
      record = JSON.parse(raw) as StoredSecretFile;
    } catch {
      throw new AppError('Stored credential file is corrupted.', { code: ErrorCodes.SECRET_STORE_UNAVAILABLE, status: 503, details: { name } });
    }
    if (record.key !== name) throw new AppError('Stored credential does not match the requested key.', { code: ErrorCodes.SECRET_STORE_UNAVAILABLE, status: 503 });
    try {
      if (record.backend === 'dpapi') return await this.dpapiUnprotect(record.data ?? '');
      if (record.backend === 'encrypted-file') {
        const key = await this.getMasterKey();
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(record.iv ?? '', 'base64'));
        decipher.setAuthTag(Buffer.from(record.tag ?? '', 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(record.data ?? '', 'base64')), decipher.final()]).toString('utf8');
      }
      if (record.backend === 'keychain') {
        const result = spawnSync('security', ['find-generic-password', '-a', name, '-s', 'osmium', '-w'], { timeout: 15_000, windowsHide: true });
        if (result.error || result.status !== 0) return null;
        return result.stdout.toString('utf8').replace(/\r?\n$/, '');
      }
      if (record.backend === 'secret-tool') {
        const result = spawnSync('secret-tool', ['lookup', 'service', 'osmium', 'key', name], { timeout: 15_000, windowsHide: true });
        if (result.error || result.status !== 0) return null;
        return result.stdout.toString('utf8');
      }
      return null;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('Unable to decrypt the stored credential with this OS user account.', {
        code: ErrorCodes.SECRET_STORE_UNAVAILABLE,
        status: 503,
        details: { name, cause: (error as Error).message },
      });
    }
  }

  async has(name: string): Promise<boolean> {
    return (await this.get(name)) !== null;
  }

  async delete(name: string): Promise<boolean> {
    this.assertName(name);
    await this.ensureReady();
    const backend = this.backend as SecretBackendInfo;
    if (backend.name === 'memory') return this.memory.delete(name);

    const target = this.fileFor(name);
    let record: StoredSecretFile | null = null;
    try {
      record = JSON.parse(await fs.readFile(target, 'utf8')) as StoredSecretFile;
    } catch {
      record = null;
    }
    let removed = false;
    try {
      await fs.unlink(target);
      removed = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (record?.backend === 'keychain') {
      spawnSync('security', ['delete-generic-password', '-a', name, '-s', 'osmium'], { timeout: 10_000, windowsHide: true });
    } else if (record?.backend === 'secret-tool') {
      spawnSync('secret-tool', ['clear', 'service', 'osmium', 'key', name], { timeout: 10_000, windowsHide: true });
    }
    return removed;
  }

  async list(): Promise<SecretsList> {
    await this.ensureReady();
    const backend = this.backend as SecretBackendInfo;
    if (backend.name === 'memory') {
      return {
        backend,
        keys: [...this.memory.keys()].sort().map((name) => ({ name, backend: 'memory', updatedAt: null })),
      };
    }
    const keys: SecretsList['keys'] = [];
    let files: string[] = [];
    try {
      files = await fs.readdir(this.secretsDir);
    } catch {
      files = [];
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        const record = JSON.parse(await fs.readFile(path.join(this.secretsDir, file), 'utf8')) as StoredSecretFile;
        if (record && typeof record.key === 'string') keys.push({ name: record.key, backend: record.backend ?? null, updatedAt: record.updatedAt ?? null });
      } catch {
        // Ignore unreadable entries; they are reported when accessed by name.
      }
    }
    keys.sort((a, b) => a.name.localeCompare(b.name));
    return { backend, keys };
  }

  /** Permanently remove every stored secret across the active backend. */
  async clearAll(): Promise<number> {
    await this.ensureReady();
    const listed = await this.list();
    let deleted = 0;
    for (const entry of listed.keys) {
      if (await this.delete(entry.name)) deleted += 1;
    }
    if (this.backend?.name === 'memory') {
      deleted += this.memory.size;
      this.memory.clear();
    } else {
      try {
        await fs.rm(this.secretsDir, { recursive: true, force: true });
      } catch {
        // Ignore missing directory
      }
    }
    this.masterKey?.fill(0);
    this.masterKey = null;
    this.logger.warn(`Cleared all stored secrets (${deleted} removed).`);
    return deleted;
  }

  /* --------------------------- DPAPI helpers --------------------------- */

  private async dpapiProtect(value: string): Promise<string> {
    const script =
      "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $p=[Text.Encoding]::UTF8.GetBytes($env:OSMIUM_DPAPI_IN); $e=[Security.Cryptography.ProtectedData]::Protect($p,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($e))";
    try {
      const out = await this.runPowerShell(script, { OSMIUM_DPAPI_IN: value });
      const trimmed = out.trim();
      if (!trimmed) throw new Error('DPAPI returned no data');
      return trimmed;
    } catch (error) {
      this.logger.error(`DPAPI protect failed: ${(error as Error).message}`);
      throw new AppError('Windows DPAPI failed to protect the credential.', { code: ErrorCodes.SECRET_STORE_UNAVAILABLE, status: 503 });
    }
  }

  private async dpapiUnprotect(cipherBase64: string): Promise<string> {
    const script =
      "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $e=[Convert]::FromBase64String($env:OSMIUM_DPAPI_IN); $p=[Security.Cryptography.ProtectedData]::Unprotect($e,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Text.Encoding]::UTF8.GetString($p))";
    const out = await this.runPowerShell(script, { OSMIUM_DPAPI_IN: cipherBase64 });
    return out;
  }

  /* ----------------------- Encrypted fallback helpers ------------------ */

  private async getMasterKey(): Promise<Buffer> {
    if (this.masterKey) return this.masterKey;
    const keyPath = path.join(this.keysDir, 'secret.key');
    await fs.mkdir(this.keysDir, { recursive: true, mode: 0o700 });
    try {
      const existing = (await fs.readFile(keyPath, 'utf8')).trim();
      const buffer = Buffer.from(existing, 'hex');
      if (buffer.length !== 32) throw new Error('Master key file is invalid');
      this.masterKey = buffer;
      return buffer;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new AppError('The local master key file is unreadable or corrupted.', { code: ErrorCodes.SECRET_STORE_UNAVAILABLE, status: 503, details: { keyPath } });
      }
    }
    const key = crypto.randomBytes(32);
    try {
      await fs.writeFile(keyPath, key.toString('hex'), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        const existing = Buffer.from((await fs.readFile(keyPath, 'utf8')).trim(), 'hex');
        if (existing.length !== 32) throw new AppError('The local master key file is invalid.', { code: ErrorCodes.SECRET_STORE_UNAVAILABLE, status: 503 });
        this.masterKey = existing;
        return existing;
      }
      throw error;
    }
    this.masterKey = key;
    return key;
  }
}
