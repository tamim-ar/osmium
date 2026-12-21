import { Injectable } from '@nestjs/common';
import {
  ApiCollectionCreateInputSchema,
  ApiCollectionUpdateInputSchema,
  ApiRequestDraftSchema,
  ApiResponseSchema,
  ApiSendInputSchema,
  type ApiAssertion,
  type ApiAuth,
  type ApiAuthInput,
  type ApiBodyType,
  type ApiCollection,
  type ApiCollectionCreateInput,
  type ApiCollectionUpdateInput,
  type ApiHistoryEntry,
  type ApiRequest,
  type ApiRequestDraft,
  type ApiResponse,
  type ApiSendInput,
  type ApiVariable,
  type ApiVariableInput,
  type HttpMethod,
  type KeyValue,
} from '@nexora/types';
import { AppError, ErrorCodes, errorMessage, newId, nowIso, redactSecrets } from '@nexora/shared';
import { sha256Hex } from '@nexora/json-database';
import { DatabaseService } from '../database/database.module';
import { SecretStoreService } from '../secrets/secret-store.service';
import { EngineClientService } from '../engine/engine.client';
import { ActivityService } from '../activity/activity.module';
import { parseOrThrow, requireConfirm } from '../common/zod';
import { byNewest, byOldest } from '../common/helpers';

export const MAX_COLLECTION_REQUESTS = 200;
export const MAX_API_HISTORY = 300;
const DEFAULT_TIMEOUT_MS = 30_000;
const API_SECRET_REF_PATTERN = /^api\.(?:auth|var)\.[A-Za-z0-9._:-]+$/;
const VARIABLE_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;

/* -------------------------------------------------------------------------- */
/*                              Engine payload types                          */
/* -------------------------------------------------------------------------- */

export interface EngineAuthSpec {
  type: ApiAuth['type'];
  token?: string | null;
  username?: string | null;
  password?: string | null;
  apiKeyName?: string | null;
  apiKeyIn?: 'header' | 'query' | null;
  apiKeyValue?: string | null;
}

export interface EngineRequestSpec {
  name: string;
  method: HttpMethod;
  url: string;
  headers: KeyValue[];
  queryParams: KeyValue[];
  bodyType: ApiBodyType;
  body: string;
  auth: EngineAuthSpec;
  assertions: ApiAssertion[];
}

export interface ResolvedSecrets {
  values: string[];
}

/* -------------------------------------------------------------------------- */
/*                                  Helpers                                   */
/* -------------------------------------------------------------------------- */

/** Derive the deterministic secret-store key for a collection variable. */
export function variableSecretRef(collectionId: string, key: string): string {
  return `api.var.${collectionId}.${sha256Hex(key).slice(0, 16)}`;
}

/** Derive the deterministic secret-store key for a request's auth descriptor. */
export function authSecretRef(collectionId: string, requestId: string): string {
  return `api.auth.${collectionId}.${sha256Hex(requestId).slice(0, 16)}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isNonEmpty(value: string | undefined | null): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Replace every resolved secret value inside a string with `[REDACTED]`. */
export function scrubSecretValues(text: string, secretValues: string[]): string {
  let output = text;
  const sorted = [...new Set(secretValues.filter((value) => value.length >= 4))].sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    if (output.includes(secret)) output = output.split(secret).join('[REDACTED]');
  }
  return output;
}

/** Substitute `{{variable}}` placeholders; throws a 400 when a placeholder is unresolved. */
export function interpolateVariables(template: string, variables: Record<string, string>, context = 'request'): string {
  if (!template) return template;
  return template.replace(VARIABLE_RE, (match, rawName: string) => {
    const name = rawName.trim();
    if (!Object.prototype.hasOwnProperty.call(variables, name)) {
      throw AppError.validation(`Unresolved variable {{${name}}} in ${context}. Add '${name}' to the collection variables or fix the placeholder.`);
    }
    return variables[name] ?? '';
  });
}

function applySubstitutions(text: string, variables: Record<string, string>, context: string): string {
  return interpolateVariables(text, variables, context);
}

function parseBasicSecret(value: string): { username: string; password: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw AppError.validation('Basic auth secrets must be JSON: {"username":"…","password":"…"}.');
  }
  const candidate = parsed as { username?: unknown; password?: unknown } | null;
  if (!candidate || typeof candidate !== 'object' || typeof candidate.username !== 'string' || typeof candidate.password !== 'string') {
    throw AppError.validation('Basic auth secrets must be JSON with string "username" and "password" fields.');
  }
  return { username: candidate.username, password: candidate.password };
}

function redactDisplayUrl(url: string, secretValues: string[] = [], extraQueryKey?: string | null): string {
  let output = scrubSecretValues(url, secretValues);
  output = redactSecrets(output).text;
  // Mask credentials embedded in the URL.
  output = output.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/g, '$1[REDACTED]@');
  // Mask sensitive query parameter values.
  const keys = ['token', 'access_token', 'api_key', 'apikey', 'key', 'secret', 'password', 'auth', 'sig', 'signature'];
  if (extraQueryKey) keys.push(extraQueryKey);
  for (const key of keys) {
    output = output.replace(new RegExp(`([?&]${escapeRegExp(key)}=)([^&#\\s]*)`, 'gi'), '$1[REDACTED]');
  }
  return output.slice(0, 4096);
}

@Injectable()
export class ApiTestingService {
  constructor(
    private readonly database: DatabaseService,
    private readonly secrets: SecretStoreService,
    private readonly engine: EngineClientService,
    private readonly activity: ActivityService,
  ) {}

  /* -------------------------------- collections ------------------------------- */

  async list(): Promise<ApiCollection[]> {
    const items = await this.database.collection<ApiCollection>('api-collections').list();
    return items.sort(byNewest((item) => item.updatedAt));
  }

  async requireCollection(id: string): Promise<ApiCollection> {
    const collection = await this.database.collection<ApiCollection>('api-collections').get(id);
    if (!collection) throw AppError.notFound('API collection', id);
    return collection;
  }

  get(id: string): Promise<ApiCollection> {
    return this.requireCollection(id);
  }

  private async deleteSecretRefs(refs: Iterable<string>): Promise<void> {
    for (const ref of new Set(refs)) {
      if (!API_SECRET_REF_PATTERN.test(ref)) continue;
      try {
        await this.secrets.delete(ref);
      } catch {
        // Best-effort cleanup: a stale secret is harmless and never exposed.
      }
    }
  }

  private collectionSecretRefs(collection: Pick<ApiCollection, 'variables' | 'requests'>): string[] {
    const refs: string[] = [];
    for (const variable of collection.variables) if (variable.secretRef) refs.push(variable.secretRef);
    for (const request of collection.requests) if (request.auth.secretRef) refs.push(request.auth.secretRef);
    return refs;
  }

  private async sanitizeVariables(
    collectionId: string,
    inputs: ApiVariableInput[],
    previous: ApiVariable[],
  ): Promise<ApiVariable[]> {
    const previousByKey = new Map(previous.map((item) => [item.key, item]));
    const seen = new Set<string>();
    const result: ApiVariable[] = [];
    for (const raw of inputs) {
      const key = raw.key.trim();
      if (!key) throw AppError.validation('Variable keys must not be empty.');
      if (seen.has(key)) throw AppError.validation(`Duplicate variable key '${key}'. Variable keys must be unique within a collection.`);
      seen.add(key);
      const previousVar = previousByKey.get(key);
      if (!raw.secret) {
        result.push({ key, value: raw.value ?? '', secret: false, secretRef: null, enabled: raw.enabled ?? true });
        continue;
      }
      const derivedRef = variableSecretRef(collectionId, key);
      let ref: string | null = null;
      if (isNonEmpty(raw.secretValue)) {
        await this.secrets.set(derivedRef, raw.secretValue);
        ref = derivedRef;
      } else if (isNonEmpty(raw.secretRef)) {
        if (!API_SECRET_REF_PATTERN.test(raw.secretRef)) {
          throw AppError.validation(`Secret variable '${key}' may only reference secrets stored under the api.* namespace.`);
        }
        if (!(await this.secrets.has(raw.secretRef))) {
          throw AppError.validation(`Secret reference '${raw.secretRef}' for variable '${key}' was not found in the credential store.`);
        }
        ref = raw.secretRef;
      } else if (previousVar?.secret && previousVar.secretRef && (await this.secrets.has(previousVar.secretRef))) {
        ref = previousVar.secretRef;
      }
      if (!ref) {
        throw AppError.validation(`Secret variable '${key}' needs a secret value. Provide secretValue or save a value first.`);
      }
      result.push({ key, value: '', secret: true, secretRef: ref, enabled: raw.enabled ?? true });
    }
    return result;
  }

  private async sanitizeAuth(
    collectionId: string,
    requestId: string,
    input: ApiAuthInput,
    previous: ApiAuth | undefined,
    label: string,
  ): Promise<ApiAuth> {
    const type = input.type ?? 'none';
    if (type === 'none') {
      return { type: 'none', secretRef: null, apiKeyName: null, apiKeyIn: null };
    }
    const derivedRef = authSecretRef(collectionId, requestId);
    let ref: string | null = null;
    if (isNonEmpty(input.secretValue)) {
      if (type === 'basic') parseBasicSecret(input.secretValue);
      await this.secrets.set(derivedRef, input.secretValue);
      ref = derivedRef;
    } else if (isNonEmpty(input.secretRef)) {
      if (!API_SECRET_REF_PATTERN.test(input.secretRef)) {
        throw AppError.validation(`${label}: auth may only reference secrets stored under the api.* namespace.`);
      }
      if (!(await this.secrets.has(input.secretRef))) {
        throw AppError.validation(`${label}: auth secret reference '${input.secretRef}' was not found in the credential store.`);
      }
      ref = input.secretRef;
    } else if (previous && previous.type === type && previous.secretRef && (await this.secrets.has(previous.secretRef))) {
      ref = previous.secretRef;
    }
    if (!ref) {
      throw AppError.validation(`${label}: ${type} auth requires a secret value. Enter the credential and save again.`);
    }
    if (type === 'api_key') {
      const name = (input.apiKeyName ?? previous?.apiKeyName ?? 'X-API-Key').trim() || 'X-API-Key';
      if (name.length > 120 || /[\s:]/.test(name)) {
        throw AppError.validation(`${label}: the API key name must be a valid header or query parameter name.`);
      }
      return { type: 'api_key', secretRef: ref, apiKeyName: name, apiKeyIn: input.apiKeyIn ?? previous?.apiKeyIn ?? 'header' };
    }
    return { type, secretRef: ref, apiKeyName: null, apiKeyIn: null };
  }

  private async sanitizeRequests(
    collectionId: string,
    drafts: ApiRequestDraft[],
    previous: ApiRequest[],
  ): Promise<ApiRequest[]> {
    const previousById = new Map(previous.map((item) => [item.id, item]));
    const seenIds = new Set<string>();
    const result: ApiRequest[] = [];
    for (let index = 0; index < drafts.length; index += 1) {
      const parsed = ApiRequestDraftSchema.safeParse(drafts[index]);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue ? `${issue.path.join('.') || '(request)'}: ${issue.message}` : 'invalid request';
        throw new AppError(`Request #${index + 1} is invalid — ${where}`, { code: ErrorCodes.VALIDATION_FAILED, status: 400 });
      }
      const draft = parsed.data;
      const id = draft.id ?? newId('apr');
      if (seenIds.has(id)) throw AppError.validation(`Duplicate request id '${id}' in collection.`);
      seenIds.add(id);
      const previousRequest = previousById.get(id);
      const label = `Request '${draft.name}'`;
      const auth = await this.sanitizeAuth(collectionId, id, draft.auth, previousRequest?.auth, label);
      result.push({
        id,
        name: draft.name,
        method: draft.method,
        url: draft.url,
        headers: draft.headers,
        queryParams: draft.queryParams,
        bodyType: draft.bodyType,
        body: draft.body,
        auth,
        assertions: draft.assertions,
        description: draft.description,
      });
    }
    return result;
  }

  async create(input: ApiCollectionCreateInput): Promise<ApiCollection> {
    const parsed = parseOrThrow(ApiCollectionCreateInputSchema, input, 'Invalid API collection');
    const id = newId('apic');
    const cleanupPrefixes = [`api.var.${id}.`, `api.auth.${id}.`];
    try {
      const variables = await this.sanitizeVariables(id, parsed.variables ?? [], []);
      const requests = await this.sanitizeRequests(id, parsed.requests ?? [], []);
      const now = nowIso();
      const collection: ApiCollection = {
        id,
        name: parsed.name,
        description: parsed.description ?? '',
        variables,
        requests,
        createdAt: now,
        updatedAt: now,
      };
      await this.database.collection<ApiCollection>('api-collections').insert(collection);
      await this.activity.record({
        type: 'api.collection_created',
        entityType: 'api-collection',
        entityId: id,
        summary: `Created API collection '${collection.name}' (${requests.length} request(s))`,
      });
      return collection;
    } catch (error) {
      // Roll back any secret files written for this brand-new collection so no orphans remain.
      try {
        const listed = await this.secrets.list();
        const created = listed.keys.map((key) => key.name).filter((name) => cleanupPrefixes.some((prefix) => name.startsWith(prefix)));
        await this.deleteSecretRefs(created);
      } catch {
        // Best-effort cleanup only.
      }
      throw error;
    }
  }

  async update(id: string, input: ApiCollectionUpdateInput): Promise<ApiCollection> {
    const patch = parseOrThrow(ApiCollectionUpdateInputSchema, input, 'Invalid API collection update');
    const existing = await this.requireCollection(id);
    const variables = patch.variables !== undefined ? await this.sanitizeVariables(id, patch.variables, existing.variables) : existing.variables;
    let requests = existing.requests;
    if (patch.requests !== undefined) {
      if (patch.requests.length > MAX_COLLECTION_REQUESTS) throw AppError.validation(`A collection can hold at most ${MAX_COLLECTION_REQUESTS} requests.`);
      requests = await this.sanitizeRequests(id, patch.requests, existing.requests);
    }
    const updated: ApiCollection = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      variables,
      requests,
      updatedAt: nowIso(),
    };
    const saved = await this.database.collection<ApiCollection>('api-collections').update(id, updated);
    const before = new Set(this.collectionSecretRefs(existing));
    const after = new Set(this.collectionSecretRefs(saved));
    await this.deleteSecretRefs([...before].filter((ref) => !after.has(ref)));
    await this.activity.record({
      type: 'api.collection_updated',
      entityType: 'api-collection',
      entityId: id,
      summary: `Updated API collection '${saved.name}'`,
      metadata: { fields: Object.keys(patch) },
    });
    return saved;
  }

  async remove(id: string, confirm: unknown): Promise<{ deleted: boolean; id: string; removedRequests: number }> {
    const existing = await this.requireCollection(id);
    requireConfirm(confirm, `Deleting API collection '${existing.name}' removes its requests, secret references and collection history. Pass confirm=true to proceed.`);
    const refs = this.collectionSecretRefs(existing);
    await this.database.transaction(['api-collections', 'api-history'], (tx) => {
      tx.collection<ApiCollection>('api-collections').remove(id);
      const history = tx.collection<ApiHistoryEntry>('api-history');
      const all = history.getAll();
      let changed = false;
      for (const entry of all) {
        if (entry.collectionId === id) {
          entry.collectionId = null;
          changed = true;
        }
      }
      if (changed) history.setAll(all);
    });
    await this.deleteSecretRefs(refs);
    await this.activity.record({
      type: 'api.collection_deleted',
      entityType: 'api-collection',
      entityId: id,
      summary: `Deleted API collection '${existing.name}'`,
    });
    return { deleted: true, id, removedRequests: existing.requests.length };
  }

  /** Save (insert or replace) a single request within a collection. */
  async upsertRequest(collectionId: string, draft: ApiRequestDraft): Promise<{ collection: ApiCollection; request: ApiRequest }> {
    const parsed = parseOrThrow(ApiRequestDraftSchema, draft, 'Invalid API request');
    const collection = await this.requireCollection(collectionId);
    const existingRequest = parsed.id ? collection.requests.find((item) => item.id === parsed.id) : undefined;
    const nextDraft: ApiRequestDraft = { ...parsed, id: parsed.id ?? newId('apr') };
    const drafts = existingRequest
      ? collection.requests.map((item) => (item.id === existingRequest.id ? nextDraft : item))
      : [...collection.requests, nextDraft];
    if (drafts.length > MAX_COLLECTION_REQUESTS) throw AppError.validation(`A collection can hold at most ${MAX_COLLECTION_REQUESTS} requests.`);
    const requests = await this.sanitizeRequests(collectionId, drafts, collection.requests);
    const saved = await this.database.collection<ApiCollection>('api-collections').update(collectionId, { requests, updatedAt: nowIso() });
    const before = new Set(this.collectionSecretRefs(collection));
    const after = new Set(this.collectionSecretRefs(saved));
    await this.deleteSecretRefs([...before].filter((ref) => !after.has(ref)));
    const request = saved.requests.find((item) => item.id === nextDraft.id) as ApiRequest;
    await this.activity.record({
      type: existingRequest ? 'api.request_updated' : 'api.request_created',
      entityType: 'api-collection',
      entityId: collectionId,
      summary: `${existingRequest ? 'Updated' : 'Added'} request '${request.name}' in '${saved.name}'`,
    });
    return { collection: saved, request };
  }

  async removeRequest(collectionId: string, requestId: string, confirm: unknown): Promise<ApiCollection> {
    const collection = await this.requireCollection(collectionId);
    const request = collection.requests.find((item) => item.id === requestId);
    if (!request) throw AppError.notFound('API request', requestId);
    requireConfirm(confirm, `Deleting request '${request.name}' from '${collection.name}' is permanent. Pass confirm=true to proceed.`);
    const requests = collection.requests.filter((item) => item.id !== requestId);
    const saved = await this.database.collection<ApiCollection>('api-collections').update(collectionId, { requests, updatedAt: nowIso() });
    if (request.auth.secretRef) await this.deleteSecretRefs([request.auth.secretRef]);
    await this.activity.record({
      type: 'api.request_deleted',
      entityType: 'api-collection',
      entityId: collectionId,
      summary: `Deleted request '${request.name}' from '${collection.name}'`,
    });
    return saved;
  }

  /* ------------------------------- secret resolution ------------------------- */

  /** Resolve every enabled collection variable, pulling secret values from the credential store. */
  async resolveVariables(collection: ApiCollection): Promise<Record<string, string>> {
    const values: Record<string, string> = {};
    for (const variable of collection.variables) {
      if (!variable.enabled) continue;
      if (!variable.secret) {
        values[variable.key] = variable.value;
        continue;
      }
      if (!variable.secretRef) throw AppError.validation(`Secret variable '${variable.key}' has no stored credential.`);
      const secret = await this.secrets.get(variable.secretRef);
      if (secret === null) {
        throw AppError.validation(`The credential for secret variable '${variable.key}' is missing from the credential store. Save the variable again.`);
      }
      values[variable.key] = secret;
    }
    return values;
  }

  /** Resolve a persisted auth descriptor into the engine's auth payload plus the secret values used. */
  private async resolvePersistedAuth(auth: ApiAuth, label: string): Promise<{ spec: EngineAuthSpec; secretValues: string[] }> {
    if (auth.type === 'none') return { spec: { type: 'none' }, secretValues: [] };
    if (!auth.secretRef) throw AppError.validation(`${label}: ${auth.type} auth has no stored credential.`);
    const secret = await this.secrets.get(auth.secretRef);
    if (secret === null) throw AppError.validation(`${label}: the auth credential is missing from the credential store. Edit the request and save the credential again.`);
    if (auth.type === 'bearer') {
      return { spec: { type: 'bearer', token: secret }, secretValues: [secret] };
    }
    if (auth.type === 'api_key') {
      return {
        spec: { type: 'api_key', apiKeyName: auth.apiKeyName || 'X-API-Key', apiKeyIn: auth.apiKeyIn ?? 'header', apiKeyValue: secret },
        secretValues: [secret],
      };
    }
    const basic = parseBasicSecret(secret);
    return { spec: { type: 'basic', username: basic.username, password: basic.password }, secretValues: [basic.password, basic.username].filter((v) => v.length > 0) };
  }

  /** Resolve a write-only auth draft (ad-hoc execution, no persistence). */
  private async resolveDraftAuth(auth: ApiAuthInput, label: string): Promise<{ spec: EngineAuthSpec; secretValues: string[] }> {
    const type = auth.type ?? 'none';
    if (type === 'none') return { spec: { type: 'none' }, secretValues: [] };
    let secret: string | null = null;
    if (isNonEmpty(auth.secretValue)) secret = auth.secretValue;
    else if (isNonEmpty(auth.secretRef)) {
      if (!API_SECRET_REF_PATTERN.test(auth.secretRef)) throw AppError.validation(`${label}: auth may only reference secrets under the api.* namespace.`);
      secret = await this.secrets.get(auth.secretRef);
      if (secret === null) throw AppError.validation(`${label}: auth secret reference '${auth.secretRef}' was not found in the credential store.`);
    }
    if (secret === null || secret === '') throw AppError.validation(`${label}: ${type} auth requires a secret value.`);
    if (type === 'bearer') return { spec: { type: 'bearer', token: secret }, secretValues: [secret] };
    if (type === 'api_key') {
      const name = (auth.apiKeyName ?? 'X-API-Key').trim() || 'X-API-Key';
      if (/[\s:]/.test(name)) throw AppError.validation(`${label}: the API key name must be a valid header or query parameter name.`);
      return { spec: { type: 'api_key', apiKeyName: name, apiKeyIn: auth.apiKeyIn ?? 'header', apiKeyValue: secret }, secretValues: [secret] };
    }
    const basic = parseBasicSecret(secret);
    return { spec: { type: 'basic', username: basic.username, password: basic.password }, secretValues: [basic.password, basic.username].filter((v) => v.length > 0) };
  }

  /* ----------------------------------- send ---------------------------------- */

  /**
   * Send a request through the Python engine. `request` attempts are validated by the engine,
   * the response is returned to the caller and a redacted summary is persisted in history.
   */
  async send(input: ApiSendInput): Promise<ApiResponse> {
    const parsed = parseOrThrow(ApiSendInputSchema, input, 'Invalid API request');
    let collection: ApiCollection | null = null;
    let request: ApiRequest | null = null;
    let draftAuth: { spec: EngineAuthSpec; secretValues: string[] } | null = null;
    let specName: string | null = parsed.name ?? null;

    if (parsed.collectionId) {
      collection = await this.requireCollection(parsed.collectionId);
      if (parsed.requestId && !parsed.request) {
        request = collection.requests.find((item) => item.id === parsed.requestId) ?? null;
        if (!request) throw AppError.notFound('API request', parsed.requestId);
      } else if (parsed.request) {
        const draft: ApiRequestDraft = {
          ...parsed.request,
          ...((parsed.request.id ?? parsed.requestId) ? { id: parsed.request.id ?? parsed.requestId } : {}),
        };
        if (parsed.save) {
          const saved = await this.upsertRequest(collection.id, draft);
          collection = saved.collection;
          request = saved.request;
        } else if (parsed.requestId) {
          const persisted = collection.requests.find((item) => item.id === parsed.requestId);
          if (!persisted) throw AppError.notFound('API request', parsed.requestId);
          request = persisted;
          if (parsed.request.auth.secretValue !== undefined && parsed.request.auth.secretValue !== '') {
            draftAuth = await this.resolveDraftAuth(parsed.request.auth, `Request '${persisted.name}'`);
          }
        } else {
          draftAuth = await this.resolveDraftAuth(parsed.request.auth, `Request '${parsed.request.name}'`);
          request = {
            id: parsed.request.id ?? 'adhoc',
            name: parsed.request.name,
            method: parsed.request.method,
            url: parsed.request.url,
            headers: parsed.request.headers,
            queryParams: parsed.request.queryParams,
            bodyType: parsed.request.bodyType,
            body: parsed.request.body,
            auth: { type: 'none', secretRef: null, apiKeyName: null, apiKeyIn: null },
            assertions: parsed.request.assertions,
            description: parsed.request.description,
          };
        }
      } else {
        throw AppError.validation('Provide requestId or request when sending inside a collection.');
      }
    } else if (parsed.request) {
      draftAuth = await this.resolveDraftAuth(parsed.request.auth, `Request '${parsed.request.name}'`);
      request = {
        id: parsed.request.id ?? 'adhoc',
        name: parsed.request.name,
        method: parsed.request.method,
        url: parsed.request.url,
        headers: parsed.request.headers,
        queryParams: parsed.request.queryParams,
        bodyType: parsed.request.bodyType,
        body: parsed.request.body,
        auth: { type: 'none', secretRef: null, apiKeyName: null, apiKeyIn: null },
        assertions: parsed.request.assertions,
        description: parsed.request.description,
      };
    } else {
      throw AppError.validation('Provide a request (or collectionId + requestId) to send.');
    }
    if (!request) throw AppError.validation('No request could be resolved.');

    const variables = collection ? await this.resolveVariables(collection) : {};
    const resolvedAuth = draftAuth ?? (await this.resolvePersistedAuth(request.auth, `Request '${request.name}'`));
    const secretValues: string[] = [...resolvedAuth.secretValues];
    for (const variable of collection?.variables ?? []) {
      if (variable.enabled && variable.secret && variable.key in variables) secretValues.push(variables[variable.key] as string);
    }

    const engineSpec: EngineRequestSpec = {
      name: parsed.name ?? request.name,
      method: request.method,
      url: request.url,
      headers: request.headers,
      queryParams: request.queryParams,
      bodyType: request.bodyType,
      body: request.body,
      auth: resolvedAuth.spec,
      assertions: request.assertions,
    };
    specName = engineSpec.name;
    const timeoutMs = parsed.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const raw = await this.engine.executeApiRequest({ request: engineSpec as unknown as Record<string, unknown>, variables, timeoutMs });
    const parsedResponse = ApiResponseSchema.safeParse(raw);
    if (!parsedResponse.success) {
      throw new AppError('The Python engine returned an unexpected API response.', {
        code: ErrorCodes.ENGINE_ERROR,
        status: 502,
        details: parsedResponse.error.issues.slice(0, 5),
      });
    }
    const response = parsedResponse.data;
    const querySecretKey = resolvedAuth.spec.type === 'api_key' && resolvedAuth.spec.apiKeyIn === 'query' ? resolvedAuth.spec.apiKeyName ?? null : null;
    const safeUrl = redactDisplayUrl(response.url || request.url, secretValues, querySecretKey);
    const passed = response.assertions.filter((item) => item.passed).length;
    const failed = response.assertions.length - passed;
    const entry: ApiHistoryEntry = {
      id: newId('apih'),
      at: response.executedAt || nowIso(),
      name: (response.name ?? specName ?? null)?.slice(0, 160) || null,
      method: response.method,
      url: safeUrl,
      collectionId: collection?.id ?? null,
      statusCode: response.statusCode,
      responseTimeMs: response.responseTimeMs,
      ok: response.ok,
      assertionsPassed: passed,
      assertionsFailed: failed,
      error: response.error ? redactSecrets(scrubSecretValues(response.error, secretValues)).text.slice(0, 2000) : null,
      durationMs: response.durationMs,
    };
    await this.database.collection<ApiHistoryEntry>('api-history').insert(entry);
    const all = await this.database.collection<ApiHistoryEntry>('api-history').list();
    if (all.length > MAX_API_HISTORY) {
      const excess = new Set([...all].sort(byOldest((item) => item.at)).slice(0, all.length - MAX_API_HISTORY).map((item) => item.id));
      await this.database.collection<ApiHistoryEntry>('api-history').removeWhere((item) => excess.has(item.id));
    }
    return {
      ...response,
      name: response.name ?? specName ?? null,
      url: safeUrl,
      error: response.error ? redactSecrets(scrubSecretValues(response.error, secretValues)).text.slice(0, 2000) : null,
      historyId: entry.id,
    };
  }

  /* --------------------------------- history --------------------------------- */

  async history(options: { collectionId?: string; limit?: number } = {}): Promise<ApiHistoryEntry[]> {
    let items = await this.database.collection<ApiHistoryEntry>('api-history').list();
    if (options.collectionId) items = items.filter((item) => item.collectionId === options.collectionId);
    const limit = Math.min(500, Math.max(1, options.limit ?? 100));
    return items.sort(byNewest((item) => item.at)).slice(0, limit);
  }

  async clearHistory(confirm: unknown, collectionId?: string): Promise<{ cleared: number }> {
    requireConfirm(confirm, 'Clearing API request history is permanent. Pass confirm=true to proceed.');
    const cleared = await this.database.transaction(['api-history'], (tx) => {
      const col = tx.collection<ApiHistoryEntry>('api-history');
      const all = col.getAll();
      const keep = collectionId ? all.filter((item) => item.collectionId !== collectionId) : [];
      col.setAll(keep);
      return all.length - keep.length;
    });
    await this.activity.record({
      type: 'api.history_cleared',
      entityType: 'api-collection',
      entityId: collectionId ?? 'all',
      summary: `Cleared ${cleared} API request history entr${cleared === 1 ? 'y' : 'ies'}`,
    });
    return { cleared };
  }

  /* --------------------------- engine payloads for jobs ---------------------- */

  /**
   * Build a self-contained engine request spec for a saved request: variables are substituted
   * and secret references resolved in the API process. The returned spec contains secret
   * material and must never be persisted.
   */
  async buildJobRequest(
    collection: ApiCollection,
    request: ApiRequest,
    variables: Record<string, string>,
    secretValues: string[],
  ): Promise<EngineRequestSpec> {
    const resolvedAuth = await this.resolvePersistedAuth(request.auth, `Request '${request.name}'`);
    secretValues.push(...resolvedAuth.secretValues);
    const auth: EngineAuthSpec = { ...resolvedAuth.spec };
    const context = `request '${request.name}'`;
    const substitute = (value: string | null | undefined): string | null | undefined =>
      typeof value === 'string' && value.length > 0 ? applySubstitutions(value, variables, context) : value;
    const spec: EngineRequestSpec = {
      name: request.name,
      method: request.method,
      url: applySubstitutions(request.url, variables, context),
      headers: request.headers.map((header) => ({ ...header, key: applySubstitutions(header.key, variables, context), value: applySubstitutions(header.value, variables, context) })),
      queryParams: request.queryParams.map((param) => ({ ...param, key: applySubstitutions(param.key, variables, context), value: applySubstitutions(param.value, variables, context) })),
      bodyType: request.bodyType,
      body: request.bodyType === 'none' ? '' : applySubstitutions(request.body, variables, context),
      auth: {
        type: auth.type,
        ...(auth.token !== undefined ? { token: substitute(auth.token) } : {}),
        ...(auth.username !== undefined ? { username: substitute(auth.username) } : {}),
        ...(auth.password !== undefined ? { password: substitute(auth.password) } : {}),
        ...(auth.apiKeyName !== undefined ? { apiKeyName: substitute(auth.apiKeyName) } : {}),
        ...(auth.apiKeyIn !== undefined ? { apiKeyIn: auth.apiKeyIn } : {}),
        ...(auth.apiKeyValue !== undefined ? { apiKeyValue: substitute(auth.apiKeyValue) } : {}),
      },
      assertions: request.assertions,
    };
    void collection;
    return spec;
  }

  /** Sanitized description of a request that is safe to persist in a job record. */
  describeRequestForJob(request: Pick<ApiRequest, 'name' | 'method' | 'url'>, secretValues: string[] = []): Record<string, unknown> {
    return {
      name: request.name,
      method: request.method,
      url: redactDisplayUrl(request.url, secretValues),
    };
  }
}

export { errorMessage };
