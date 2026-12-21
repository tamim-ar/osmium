import fs from 'node:fs/promises';
import { Inject, Injectable } from '@nestjs/common';
import {
  SettingsSchema,
  SettingsUpdateInputSchema,
  type IntegrationsDoc,
  type PublicSettings,
  type Settings,
  type SettingsUpdateInput,
} from '@nexora/types';
import { AppError, ErrorCodes } from '@nexora/shared';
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
    return this.database.document<Settings>('settings').get();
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
    const validated = parseOrThrow(SettingsSchema, merged, 'Invalid settings');
    await this.database.document<Settings>('settings').set(validated);
    this.database.applyBackupPolicy(validated);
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
