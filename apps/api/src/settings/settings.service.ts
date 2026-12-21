import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { Inject, Injectable } from '@nestjs/common';
import path from 'node:path';
import { resolveDefaultRepositoriesDir } from '@osmium/config';
import {
  SettingsSchema,
  SettingsUpdateInputSchema,
  type IntegrationsDoc,
  type PublicSettings,
  type Repository,
  type Settings,
  type SettingsUpdateInput,
} from '@osmium/types';
import { AppError, ErrorCodes } from '@osmium/shared';
import { DatabaseService } from '../database/database.module';
import { createDefaultSettings } from '../database/defaults';
import { RUNTIME_CONFIG, type RuntimeConfig } from '../runtime/runtime.config';
import { ActivityService } from '../activity/activity.module';
import { SecretStoreService } from '../secrets/secret-store.service';
import { parseOrThrow } from '../common/zod';

export const FACTORY_RESET_PHRASE = 'RESET OSMIUM';

const RECORD_COLLECTIONS = [
  'projects',
  'repositories',
  'devices',
  'requirements',
  'test-plans',
  'test-suites',
  'test-cases',
  'test-runs',
  'defects',
  'environments',
  'monitor-checks',
  'notifications',
  'conversations',
  'osm-memory',
  'activity',
  'attachments',
  'jobs',
  'api-collections',
  'api-history',
  'sync-history',
] as const;

@Injectable()
export class SettingsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly activity: ActivityService,
    private readonly secrets: SecretStoreService,
    @Inject(RUNTIME_CONFIG) private readonly runtime: RuntimeConfig,
  ) {}

  /** Full internal settings document (includes the install-internal pairing salt). */
  async get(): Promise<Settings> {
    const settings = await this.database.document<Settings>('settings').get();
    const defaultRoot = settings.repositories?.defaultRoot?.trim() || resolveDefaultRepositoriesDir(this.runtime.env);
    return {
      ...settings,
      repositories: { ...settings.repositories, defaultRoot },
    };
  }

  /** Settings safe to return over HTTP (pairing salt removed). */
  async getPublic(): Promise<PublicSettings> {
    const settings = await this.get();
    const { pairingSalt: _hidden, ...security } = settings.security;
    return { ...settings, security };
  }

  async update(input: SettingsUpdateInput): Promise<PublicSettings> {
    const patch = parseOrThrow(SettingsUpdateInputSchema, input, 'Invalid settings update');
    const current = await this.get();
    const merged: Settings = {
      ...current,
      ...(patch.workspaceName !== undefined ? { workspaceName: patch.workspaceName } : {}),
      ...(patch.theme !== undefined ? { theme: patch.theme } : {}),
      ai: { ...current.ai, ...(patch.ai ?? {}) },
      github: { ...current.github, ...(patch.github ?? {}) },
      repositories: { ...current.repositories, ...(patch.repositories ?? {}) },
      engine: { ...current.engine, ...(patch.engine ?? {}) },
      database: { ...current.database, ...(patch.database ?? {}) },
      monitoring: { ...current.monitoring, ...(patch.monitoring ?? {}) },
      automation: { ...current.automation, ...(patch.automation ?? {}) },
      onboarding: { ...current.onboarding, ...(patch.onboarding ?? {}) },
      security: current.security,
      updatedAt: new Date().toISOString(),
    };
    // Engine URL must be a valid http(s) URL when changed.
    if (patch.engine?.url !== undefined) {
      try {
        const url = new URL(merged.engine.url);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('bad protocol');
      } catch {
        throw AppError.validation('Engine URL must be a valid http(s) URL.');
      }
      merged.engine.url = merged.engine.url.replace(/\/+$/, '');
    }
    const previousReposRoot = current.repositories?.defaultRoot?.trim() || resolveDefaultRepositoriesDir(this.runtime.env);
    if (patch.repositories?.defaultRoot !== undefined) {
      const raw = patch.repositories.defaultRoot.trim();
      if (!raw) {
        merged.repositories.defaultRoot = resolveDefaultRepositoriesDir(this.runtime.env);
      } else {
        const base = this.runtime.env.OSMIUM_ENV_DIR || this.runtime.env.OSMIUM_ROOT || process.cwd();
        merged.repositories.defaultRoot = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(base, raw);
      }
    }
    const validated = parseOrThrow(SettingsSchema, merged, 'Invalid settings');
    await this.database.document<Settings>('settings').set(validated);
    this.database.applyBackupPolicy(validated);

    // If the default repositories root changed, safely relocate/remap mapped repos inside the old root.
    const nextReposRoot = validated.repositories.defaultRoot;
    const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
    if (patch.repositories?.defaultRoot !== undefined && norm(previousReposRoot) !== norm(nextReposRoot)) {
      await this.relocateRepositories(previousReposRoot, nextReposRoot);
    }
    const changed = Object.keys(patch).filter((key) => key !== undefined);
    if (changed.length > 0) {
      await this.activity.record({
        type: 'settings.updated',
        entityType: 'settings',
        entityId: 'settings',
        summary: `Updated settings: ${changed.join(', ')}`,
      });
    }
    return this.getPublic();
  }

  /** Move or remap repositories from `oldRoot` into `newRoot` without overwriting existing folders or moving OSMIUM itself. */
  private async relocateRepositories(oldRoot: string, newRoot: string): Promise<void> {
    const resolvedOld = path.resolve(oldRoot);
    const resolvedNew = path.resolve(newRoot);
    const osmiumRoot = path.resolve(this.runtime.env.OSMIUM_ROOT || process.cwd());
    const samePath = (a: string, b: string) =>
      (process.platform === 'win32' ? path.resolve(a).toLowerCase() : path.resolve(a)) ===
      (process.platform === 'win32' ? path.resolve(b).toLowerCase() : path.resolve(b));
    const isInside = (parent: string, child: string) => {
      const rel = path.relative(path.resolve(parent), path.resolve(child));
      return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
    };

    await fs.mkdir(resolvedNew, { recursive: true });
    const repoCollection = this.database.collection<Repository>('repositories');
    const repos = await repoCollection.list();
    let moved = 0;
    let remapped = 0;
    let skipped = 0;

    for (const repo of repos) {
      if (!repo.local) continue;
      const oldPath = path.resolve(repo.local.path);
      // Never move the running OSMIUM app folder itself or folders already inside newRoot.
      if (samePath(oldPath, osmiumRoot) || isInside(resolvedNew, oldPath) || samePath(oldPath, resolvedNew)) {
        skipped += 1;
        continue;
      }
      if (!isInside(resolvedOld, oldPath) || !existsSync(oldPath)) continue;
      // Avoid moving a parent directory into its own subdirectory.
      if (isInside(oldPath, resolvedNew)) {
        skipped += 1;
        continue;
      }

      const folderName = path.basename(oldPath);
      const targetDir = path.join(resolvedNew, folderName);
      if (existsSync(targetDir)) {
        if (existsSync(path.join(targetDir, '.git'))) {
          await repoCollection.update(repo.id, {
            local: { ...repo.local, path: targetDir },
            updatedAt: new Date().toISOString(),
          });
          remapped += 1;
        } else {
          skipped += 1;
        }
        continue;
      }

      try {
        try {
          await fs.rename(oldPath, targetDir);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === 'EXDEV') {
            await fs.cp(oldPath, targetDir, { recursive: true, preserveTimestamps: true });
            await fs.rm(oldPath, { recursive: true, force: true });
          } else {
            throw err;
          }
        }
        await repoCollection.update(repo.id, {
          local: { ...repo.local, path: targetDir },
          updatedAt: new Date().toISOString(),
        });
        moved += 1;
      } catch {
        skipped += 1;
      }
    }

    if (moved > 0 || remapped > 0 || skipped > 0) {
      await this.activity.record({
        type: 'repositories.relocated',
        entityType: 'settings',
        entityId: 'settings',
        summary: `Updated repositories root to ${resolvedNew}: ${moved} moved, ${remapped} remapped existing, ${skipped} skipped.`,
        metadata: { oldRoot: resolvedOld, newRoot: resolvedNew, moved, remapped, skipped },
      });
    }
  }

  /** Reset workspace settings to defaults while preserving the pairing salt. Requires confirmation. */
  async reset(confirm: boolean): Promise<PublicSettings> {
    if (confirm !== true) {
      throw new AppError('Resetting settings requires explicit confirmation.', { code: ErrorCodes.CONFIRMATION_REQUIRED, status: 409 });
    }
    const current = await this.get();
    const defaults = createDefaultSettings(this.runtime.env);
    const next: Settings = {
      ...defaults,
      security: { ...defaults.security, pairingSalt: current.security.pairingSalt },
      github: current.github, // keep the OAuth client id, which is configuration rather than a preference
      updatedAt: new Date().toISOString(),
    };
    await this.database.document<Settings>('settings').set(next);
    this.database.applyBackupPolicy(next);
    await this.activity.record({ type: 'settings.reset', entityType: 'settings', entityId: 'settings', summary: 'Reset settings to defaults' });
    return this.getPublic();
  }

  async pairingSalt(): Promise<string> {
    return (await this.get()).security.pairingSalt;
  }

  /**
   * Security factory reset: wipes all stored credentials (GitHub OAuth token, Groq API key, etc.),
   * clears every database collection, removes backups/artifacts/logs/temp files, and resets settings.
   * Requires typing the exact confirmation phrase.
   */
  async factoryReset(confirmationText: string): Promise<{ ok: true; wipedAt: string; secretsDeleted: number; collectionsReset: number }> {
    if (confirmationText.trim() !== FACTORY_RESET_PHRASE) {
      throw new AppError(`Type "${FACTORY_RESET_PHRASE}" exactly to confirm wiping all data from this device.`, {
        code: ErrorCodes.CONFIRMATION_REQUIRED,
        status: 409,
      });
    }

    const secretsDeleted = await this.secrets.clearAll();
    const now = new Date().toISOString();
    const freshSettings = createDefaultSettings(this.runtime.env);
    freshSettings.github.clientId = '';
    freshSettings.updatedAt = now;

    for (const name of RECORD_COLLECTIONS) {
      await this.database.collection<{ id: string }>(name).replaceAll([]);
    }
    await this.database.document<IntegrationsDoc>('integrations').set({ github: null, updatedAt: now });
    await this.database.document<Record<string, number>>('counters').set({});
    await this.database.document<Settings>('settings').set(freshSettings);
    this.database.applyBackupPolicy(freshSettings);

    const dirsToWipe = [
      this.runtime.layout.databaseBackups,
      this.runtime.layout.backups,
      this.runtime.layout.attachments,
      this.runtime.layout.screenshots,
      this.runtime.layout.videos,
      this.runtime.layout.logs,
      this.runtime.layout.reports,
      this.runtime.layout.temp,
      this.runtime.layout.projects,
      this.runtime.layout.repositories,
      this.runtime.layout.engineJobs,
    ];
    for (const dir of dirsToWipe) {
      await fs.rm(dir, { recursive: true, force: true });
      await fs.mkdir(dir, { recursive: true });
    }

    return {
      ok: true,
      wipedAt: now,
      secretsDeleted,
      collectionsReset: RECORD_COLLECTIONS.length + 3,
    };
  }
}
