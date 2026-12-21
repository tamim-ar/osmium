import { Injectable, Logger } from '@nestjs/common';
import {
  EngineHealthSchema,
  EngineJobSchema,
  type EngineHealth,
  type EngineJob,
  type Settings,
} from '@osmium/types';
import { AppError, ErrorCodes, errorMessage } from '@osmium/shared';
import { DatabaseService } from '../database/database.module';

export interface EngineHealthResult {
  url: string;
  reachable: boolean;
  health: EngineHealth | null;
  version: string | null;
  latencyMs: number | null;
  error: string | null;
}

export interface EngineJobSubmitPayload {
  kind: string;
  name: string;
  isolation: 'auto' | 'docker' | 'local';
  timeoutSeconds: number;
  repositoryPath?: string | null;
  config: Record<string, unknown>;
}

export interface EngineLogsResponse {
  jobId: string;
  offset: number;
  totalBytes: number;
  content: string;
  truncated: boolean;
}

interface EngineRequestOptions {
  timeoutMs?: number;
}

/**
 * HTTP client for the local Python engine (FastAPI). The engine is an internal helper
 * process on loopback: it never owns persistent data and all results are persisted by the API.
 */
@Injectable()
export class EngineClientService {
  private readonly logger = new Logger('EngineClient');

  constructor(private readonly database: DatabaseService) {}

  async endpoint(): Promise<{ url: string; timeoutMs: number }> {
    const settings = await this.database.document<Settings>('settings').get();
    return { url: settings.engine.url.replace(/\/+$/, ''), timeoutMs: settings.engine.requestTimeoutMs };
  }

  private async buildUrl(pathname: string): Promise<string> {
    const { url } = await this.endpoint();
    return `${url}${pathname.startsWith('/') ? pathname : `/${pathname}`}`;
  }

  private mapEngineError(status: number, payload: unknown): AppError {
    const body = (payload && typeof payload === 'object' ? payload : {}) as { code?: unknown; message?: unknown; details?: unknown; detail?: unknown };
    const code = typeof body.code === 'string' ? body.code : 'ENGINE_ERROR';
    let message = typeof body.message === 'string' ? body.message : typeof body.detail === 'string' ? body.detail : `Python engine request failed (HTTP ${status}).`;
    if (code === 'PATH_NOT_ALLOWED') {
      message = message || 'The Python engine rejected the repository path because it is outside its allowed workspaces.';
      return new AppError(message, { code: ErrorCodes.PATH_NOT_ALLOWED, status: 403, details: body.details });
    }
    if (code === 'VALIDATION_FAILED' || status === 422 || status === 400) {
      return new AppError(message, { code: ErrorCodes.VALIDATION_FAILED, status: 400, details: body.details });
    }
    if (code === 'JOB_NOT_FOUND' || status === 404) {
      return new AppError(message, { code: ErrorCodes.JOB_NOT_FOUND, status: 404, details: body.details });
    }
    if (code === 'JOB_NOT_CANCELLABLE' || code === 'AUTHORIZATION_REQUIRED') {
      return new AppError(message, { code, status: 409, details: body.details });
    }
    if (code === 'CAPABILITY_UNAVAILABLE') {
      return new AppError(message, { code: ErrorCodes.CAPABILITY_UNAVAILABLE, status: 409, details: body.details });
    }
    if (status >= 500) {
      return new AppError(message, { code: 'ENGINE_ERROR', status: 502, details: body.details });
    }
    return new AppError(message, { code: 'ENGINE_ERROR', status: status >= 400 ? status : 502, details: body.details });
  }

  private async rawRequest(method: string, pathname: string, body?: unknown, options: EngineRequestOptions = {}): Promise<Response> {
    const { url, timeoutMs } = await this.endpoint();
    const target = `${url}${pathname.startsWith('/') ? pathname : `/${pathname}`}`;
    const effectiveTimeout = options.timeoutMs ?? timeoutMs;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response: Response;
    try {
      response = await fetch(target, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(effectiveTimeout),
      });
    } catch (error) {
      const name = (error as Error).name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new AppError('The Python engine did not respond in time.', {
          code: ErrorCodes.ENGINE_TIMEOUT,
          status: 504,
          details: { url, timeoutMs: effectiveTimeout, path: pathname },
        });
      }
      throw new AppError(
        'The Python engine is not reachable. Start it with `pnpm dev:engine` (or `node scripts/engine.mjs dev`) and check the engine URL in Settings.',
        { code: ErrorCodes.ENGINE_UNAVAILABLE, status: 503, details: { url, path: pathname, cause: errorMessage(error) } },
      );
    }
    return response;
  }

  private async parseJson(response: Response): Promise<unknown> {
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return { message: text.slice(0, 500) };
    }
  }

  private async jsonRequest<T>(method: string, pathname: string, body?: unknown, options: EngineRequestOptions = {}): Promise<T> {
    const response = await this.rawRequest(method, pathname, body, options);
    const payload = await this.parseJson(response);
    if (!response.ok) throw this.mapEngineError(response.status, payload);
    return payload as T;
  }

  /* --------------------------------- health --------------------------------- */

  async health(): Promise<EngineHealthResult> {
    const { url } = await this.endpoint();
    const started = Date.now();
    try {
      const response = await this.rawRequest('GET', '/health', undefined, { timeoutMs: 4000 });
      const latencyMs = Date.now() - started;
      const payload = await this.parseJson(response);
      if (!response.ok) {
        return { url, reachable: false, health: null, version: null, latencyMs, error: `Engine health check failed (HTTP ${response.status}).` };
      }
      const parsed = EngineHealthSchema.safeParse(payload);
      if (!parsed.success) {
        return { url, reachable: false, health: null, version: null, latencyMs, error: 'Engine health response has an unexpected shape.' };
      }
      return { url, reachable: true, health: parsed.data, version: parsed.data.version, latencyMs, error: null };
    } catch (error) {
      const latencyMs = Date.now() - started;
      const message = error instanceof AppError ? error.message : errorMessage(error);
      return { url, reachable: false, health: null, version: null, latencyMs, error: message };
    }
  }

  /* -------------------------------- workspaces ------------------------------- */

  async registerWorkspace(path: string): Promise<{ path: string; allowedRoots: string[] }> {
    return this.jsonRequest('POST', '/workspaces/register', { path }, { timeoutMs: 8000 });
  }

  async listWorkspaces(): Promise<{ allowedRoots: string[] }> {
    return this.jsonRequest('GET', '/workspaces', undefined, { timeoutMs: 5000 });
  }

  /* ----------------------------------- jobs ---------------------------------- */

  async submitJob(payload: EngineJobSubmitPayload): Promise<EngineJob> {
    const raw = await this.jsonRequest<Record<string, unknown>>('POST', '/jobs', payload);
    return this.parseJob(raw);
  }

  private parseJob(raw: Record<string, unknown>): EngineJob {
    const parsed = EngineJobSchema.safeParse(raw);
    if (!parsed.success) {
      this.logger.warn(`Unexpected engine job payload; normalizing missing fields.`);
      const fallback = {
        ...raw,
        status: raw.status ?? 'error',
        isolationRequested: raw.isolationRequested ?? 'auto',
        artifacts: Array.isArray(raw.artifacts) ? raw.artifacts : [],
        logBytes: typeof raw.logBytes === 'number' ? raw.logBytes : 0,
        stdoutTruncated: Boolean(raw.stdoutTruncated),
        timeoutSeconds: typeof raw.timeoutSeconds === 'number' ? raw.timeoutSeconds : 120,
      };
      const retry = EngineJobSchema.safeParse(fallback);
      if (!retry.success) {
        throw new AppError('The Python engine returned an invalid job description.', { code: ErrorCodes.ENGINE_ERROR, status: 502, details: retry.error.issues.slice(0, 5) });
      }
      return retry.data;
    }
    return parsed.data;
  }

  async getJob(engineJobId: string): Promise<EngineJob> {
    const raw = await this.jsonRequest<Record<string, unknown>>('GET', `/jobs/${encodeURIComponent(engineJobId)}`);
    return this.parseJob(raw);
  }

  async cancelJob(engineJobId: string): Promise<EngineJob> {
    const raw = await this.jsonRequest<{ ok: boolean; job: Record<string, unknown> }>('POST', `/jobs/${encodeURIComponent(engineJobId)}/cancel`);
    return this.parseJob(raw.job);
  }

  async getLogs(engineJobId: string, offset = 0, limit = 65536): Promise<EngineLogsResponse> {
    return this.jsonRequest('GET', `/jobs/${encodeURIComponent(engineJobId)}/logs?offset=${offset}&limit=${limit}`);
  }

  async downloadArtifact(engineJobId: string, name: string): Promise<{ buffer: Buffer; contentType: string }> {
    const response = await this.rawRequest('GET', `/jobs/${encodeURIComponent(engineJobId)}/artifacts/${encodeURIComponent(name)}`, undefined, { timeoutMs: 30_000 });
    if (!response.ok) {
      const payload = await this.parseJson(response);
      throw this.mapEngineError(response.status, payload);
    }
    const arrayBuffer = await response.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuffer),
      contentType: response.headers.get('content-type') || 'application/octet-stream',
    };
  }

  /* ------------------------------- API testing ------------------------------- */

  async executeApiRequest(payload: { request: Record<string, unknown>; variables: Record<string, string>; timeoutMs: number }): Promise<Record<string, unknown>> {
    return this.jsonRequest('POST', '/api-testing/execute', payload, { timeoutMs: Math.min(75_000, payload.timeoutMs + 10_000) });
  }

  async monitoringCheck(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const timeout = typeof payload.timeoutMs === 'number' ? payload.timeoutMs : 10_000;
    return this.jsonRequest('POST', '/monitoring/check', payload, { timeoutMs: Math.min(70_000, timeout + 8000) });
  }

  async analyzeLogs(payload: { content: string; filename?: string | null; maxLines?: number }): Promise<Record<string, unknown>> {
    return this.jsonRequest('POST', '/logs/analyze', payload, { timeoutMs: 20_000 });
  }
}
