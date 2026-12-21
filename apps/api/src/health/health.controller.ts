import { Controller, Get, Inject } from '@nestjs/common';
import type { HealthResponse } from '@osmium/types';
import { DatabaseService } from '../database/database.module';
import { EngineClientService } from '../engine/engine.client';
import { RUNTIME_CONFIG, type RuntimeConfig } from '../runtime/runtime.config';

@Controller('health')
export class HealthController {
  constructor(
    @Inject(RUNTIME_CONFIG) private readonly runtime: RuntimeConfig,
    private readonly database: DatabaseService,
    private readonly engine: EngineClientService,
  ) {}

  @Get('ping')
  ping() {
    return { ok: true, service: 'osmium-api', time: new Date().toISOString() };
  }

  @Get()
  async health(): Promise<HealthResponse> {
    const [diagnostics, engineHealth] = await Promise.all([
      this.database.db.diagnostics(),
      this.engine.health(),
    ]);
    const dbOk = diagnostics.ok && this.database.isReady;
    const status = dbOk && engineHealth.reachable ? 'ok' : 'degraded';
    return {
      status,
      service: 'osmium-api',
      version: this.runtime.appVersion,
      time: new Date().toISOString(),
      uptimeSeconds: Math.max(0, (Date.now() - this.runtime.startedAt) / 1000),
      dataDir: this.runtime.dataDir,
      database: {
        ok: dbOk,
        collections: diagnostics.collections.map((c) => ({
          name: c.name,
          integrity: c.integrity,
          records: c.records,
        })),
        recoveryIncidents: diagnostics.recoveryIncidents,
        journalPending: diagnostics.journalPending,
      },
      engine: {
        status: engineHealth.reachable ? 'ok' : 'unavailable',
        url: engineHealth.url,
        version: engineHealth.version,
        latencyMs: engineHealth.latencyMs,
        error: engineHealth.error,
      },
    };
  }
}
