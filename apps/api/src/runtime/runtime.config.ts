import type { DataLayout } from '@osmium/config';

export const APP_VERSION = '0.1.0';

/** Per-application-instance runtime configuration (injected; never read from globals in services). */
export interface RuntimeConfig {
  dataDir: string;
  backupDir: string;
  layout: DataLayout;
  appVersion: string;
  /** Environment used for optional overrides (GROQ_API_KEY, OSMIUM_GITHUB_CLIENT_ID, …). */
  env: NodeJS.ProcessEnv;
  /** Disable background monitoring scheduler (used by tests and `OSMIUM_DISABLE_SCHEDULER=1`). */
  schedulerDisabled: boolean;
  startedAt: number;
}

export const RUNTIME_CONFIG = Symbol('OSMIUM_RUNTIME_CONFIG');
