import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppError, ErrorCodes, nowIso } from '@nexora/shared';
import {
  GithubRepoSchema,
  type GithubBranch,
  GithubCommit,
  GithubContributor,
  GithubDevicePollResult,
  GithubDeviceStartResult,
  GithubIssue,
  GithubPull,
  GithubRepo,
  GithubRepoListItem,
  GithubUser,
  IntegrationsDoc,
  Repository,
} from '@nexora/types';
import { DatabaseService } from '../database/database.module';
import { ActivityService } from '../activity/activity.module';
import { SecretStoreService } from '../secrets/secret-store.service';
import { SettingsService } from '../settings/settings.service';
import { RUNTIME_CONFIG, type RuntimeConfig } from '../runtime/runtime.config';
import { parseOrThrow } from '../common/zod';

export const GITHUB_TOKEN_SECRET = 'github.token';
const GITHUB_API_VERSION = '2022-11-28';
const REPO_PART = /^[A-Za-z0-9_.-]+$/;

interface DeviceSession {
  clientId: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  interval: number;
  expiresAt: number;
}

interface GithubRequestOptions {
  method?: string;
  body?: unknown;
  timeoutMs?: number;
  /** Return null instead of throwing on 404. */
  allowNotFound?: boolean;
  /** Base URL override; defaults to the REST API base. */
  oauth?: boolean;
}

interface GithubResponse<T> {
  data: T;
  status: number;
  headers: Headers;
}

function assertRepoSegments(owner: string, name: string): void {
  if (!owner || !name || !REPO_PART.test(owner) || !REPO_PART.test(name)) {
    throw AppError.validation('Invalid GitHub repository identifier.');
  }
}

@Injectable()
export class GithubService {
  private readonly logger = new Logger('GitHub');
  private deviceSession: DeviceSession | null = null;
  private repoCache: { login: string; at: number; items: GithubRepoListItem[] } | null = null;
  private readonly repoCacheTtlMs = 60_000;

  constructor(
    private readonly database: DatabaseService,
    private readonly secrets: SecretStoreService,
    private readonly settings: SettingsService,
    private readonly activity: ActivityService,
    @Inject(RUNTIME_CONFIG) private readonly runtime: RuntimeConfig,
  ) {}

  /* ------------------------------ Configuration ----------------------------- */

  private get apiBase(): string {
    return (this.runtime.env.OSMIUM_GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  }

  private get oauthBase(): string {
    return (this.runtime.env.OSMIUM_GITHUB_OAUTH_URL || 'https://github.com').replace(/\/+$/, '');
  }

  async clientIdInfo(): Promise<{ clientId: string; source: 'settings' | 'environment' | 'none' }> {
    const settings = await this.settings.get();
    const fromSettings = settings.github.clientId.trim();
    if (fromSettings) return { clientId: fromSettings, source: 'settings' };
    const fromEnv = (this.runtime.env.OSMIUM_GITHUB_CLIENT_ID ?? '').trim();
    if (fromEnv) return { clientId: fromEnv, source: 'environment' };
    return { clientId: '', source: 'none' };
  }

  private async getMeta(): Promise<IntegrationsDoc['github']> {
    const doc = await this.database.document<IntegrationsDoc>('integrations').get();
    return doc.github ?? null;
  }

  private async setMeta(github: IntegrationsDoc['github']): Promise<void> {
    const doc = await this.database.document<IntegrationsDoc>('integrations').get();
    await this.database.document<IntegrationsDoc>('integrations').set({ ...doc, github, updatedAt: nowIso() });
  }

  /* ------------------------------- HTTP plumbing ---------------------------- */

  private async githubResponse<T>(token: string, pathOrUrl: string, options: GithubRequestOptions = {}): Promise<GithubResponse<T> | null> {
    const base = options.oauth ? this.oauthBase : this.apiBase;
    const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${base}${pathOrUrl}`;
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'osmium-local',
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
    };
    if (!options.oauth) headers.Authorization = `Bearer ${token}`;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    let response: Response;
    try {
      response = await fetch(url, {
        method: options.method ?? 'GET',
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
      });
    } catch (error) {
      const name = (error as Error).name;
      const message =
        name === 'TimeoutError' || name === 'AbortError'
          ? 'GitHub did not respond in time. Check your network connection and try again.'
          : 'Could not reach GitHub. Check your network connection and try again.';
      throw new AppError(message, { code: ErrorCodes.GITHUB_API_ERROR, status: 502, details: { cause: (error as Error).message } });
    }

    const headersOut = response.headers;
    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = text;
      }
    }
    if (response.ok) return { data: parsed as T, status: response.status, headers: headersOut };
    if (response.status === 404 && options.allowNotFound) return null;

    const messageFromBody = parsed && typeof parsed === 'object' && typeof (parsed as { message?: unknown }).message === 'string' ? (parsed as { message: string }).message : '';
    const remaining = headersOut.get('x-ratelimit-remaining');
    const resetHeader = headersOut.get('x-ratelimit-reset');
    if (response.status === 429 || (response.status === 403 && remaining === '0')) {
      const resetAt = resetHeader ? new Date(Number(resetHeader) * 1000).toISOString() : null;
      throw new AppError(
        `GitHub API rate limit exceeded${resetAt ? `; it resets at ${resetAt}` : ''}.`,
        { code: ErrorCodes.GITHUB_RATE_LIMITED, status: 429, details: { resetAt, limit: headersOut.get('x-ratelimit-limit') } },
      );
    }
    if (response.status === 401) {
      throw new AppError('GitHub rejected the access token. Reconnect your GitHub account.', { code: ErrorCodes.GITHUB_AUTH_FAILED, status: 401 });
    }
    if (response.status === 403) {
      throw new AppError(messageFromBody || 'GitHub denied access to this resource. Check the token scopes or repository permissions.', {
        code: ErrorCodes.GITHUB_API_ERROR,
        status: 403,
      });
    }
    if (response.status === 404) {
      throw new AppError(messageFromBody || 'GitHub resource was not found (it may be private or deleted).', { code: ErrorCodes.GITHUB_NOT_FOUND, status: 404 });
    }
    if (response.status === 422) {
      throw new AppError(messageFromBody || 'GitHub rejected the request.', { code: ErrorCodes.VALIDATION_FAILED, status: 400, details: parsed });
    }
    throw new AppError(`GitHub API error (${response.status}): ${messageFromBody || 'unexpected response'}`, {
      code: ErrorCodes.GITHUB_API_ERROR,
      status: 502,
      details: { status: response.status },
    });
  }

  private async requireToken(): Promise<{ token: string; meta: NonNullable<IntegrationsDoc['github']> }> {
    const token = await this.secrets.get(GITHUB_TOKEN_SECRET);
    const meta = await this.getMeta();
    if (!token || !meta) {
      throw new AppError('GitHub is not connected. Connect with a personal access token or device login first.', {
        code: ErrorCodes.GITHUB_NOT_CONNECTED,
        status: 409,
      });
    }
    return { token, meta };
  }

  /* --------------------------------- Status --------------------------------- */

  async getStatus() {
    const { clientId, source } = await this.clientIdInfo();
    const token = await this.secrets.get(GITHUB_TOKEN_SECRET).catch(() => null);
    const meta = await this.getMeta();
    const connected = Boolean(token && meta);
    let rateLimit: { limit: number; remaining: number; resetAt: string | null; resource: string | null } | null = null;
    if (connected && token) {
      try {
        const res = await this.githubResponse<{ resources?: { core?: { limit: number; remaining: number; reset: number } } }>(token, '/rate_limit', { timeoutMs: 3000 });
        const core = res?.data?.resources?.core;
        if (core) rateLimit = { limit: core.limit, remaining: core.remaining, resetAt: new Date(core.reset * 1000).toISOString(), resource: 'core' };
      } catch {
        rateLimit = null;
      }
    }
    return {
      connected,
      login: connected ? meta?.login ?? null : null,
      name: connected ? meta?.name ?? null : null,
      avatarUrl: connected ? meta?.avatarUrl ?? null : null,
      htmlUrl: connected ? meta?.htmlUrl ?? null : null,
      tokenType: connected ? meta?.tokenType ?? null : null,
      connectedAt: connected ? meta?.connectedAt ?? null : null,
      clientIdConfigured: source !== 'none',
      clientIdSource: source,
      scopes: connected ? meta?.scopes ?? [] : [],
      rateLimit,
      message: connected ? null : 'Connect a GitHub account to browse repositories, pull requests and issues.',
    };
  }

  /* ------------------------------- PAT connect ------------------------------ */

  async connectPat(tokenInput: string): Promise<ReturnType<GithubService['getStatus']>> {
    const token = tokenInput.trim();
    const res = await this.githubResponse<Record<string, unknown>>(token, '/user', { timeoutMs: 12_000 });
    const user = this.mapUser(res?.data ?? {});
    const scopes = (res?.headers.get('x-oauth-scopes') ?? '')
      .split(',')
      .map((scope) => scope.trim())
      .filter(Boolean);
    await this.secrets.set(GITHUB_TOKEN_SECRET, token);
    await this.setMeta({
      login: user.login,
      id: user.id,
      name: user.name,
      avatarUrl: user.avatarUrl,
      htmlUrl: user.htmlUrl,
      tokenType: 'pat',
      connectedAt: nowIso(),
      scopes,
    });
    this.repoCache = null;
    await this.activity.record({ type: 'github.connected', entityType: 'integration', entityId: 'github', summary: `Connected GitHub account @${user.login} with a personal access token` });
    return this.getStatus();
  }

  private mapUser(raw: Record<string, unknown>): GithubUser {
    const str = (key: string): string | null => (typeof raw[key] === 'string' ? (raw[key] as string) : null);
    return {
      login: String(raw.login ?? 'unknown'),
      id: typeof raw.id === 'number' ? raw.id : 0,
      name: str('name'),
      avatarUrl: str('avatar_url'),
      htmlUrl: str('html_url'),
    };
  }

  /* ------------------------------- Device flow ------------------------------ */

  async startDeviceFlow(): Promise<GithubDeviceStartResult> {
    const { clientId } = await this.clientIdInfo();
    if (!clientId) {
      throw new AppError(
        'No GitHub OAuth client ID is configured. Add one in Settings → GitHub (or set OSMIUM_GITHUB_CLIENT_ID), or connect with a personal access token instead.',
        { code: ErrorCodes.GITHUB_DEVICE_FLOW_UNAVAILABLE, status: 400 },
      );
    }
    const res = await this.githubResponse<Record<string, unknown>>('', '/login/device/code', {
      method: 'POST',
      oauth: true,
      timeoutMs: 12_000,
      body: { client_id: clientId, scope: 'repo read:user' },
    });
    const data = res?.data ?? {};
    if (typeof data.device_code !== 'string' || typeof data.user_code !== 'string') {
      const reason = typeof data.error_description === 'string' ? data.error_description : typeof data.error === 'string' ? data.error : 'unexpected response';
      throw new AppError(`GitHub device flow could not be started: ${reason}`, {
        code: ErrorCodes.GITHUB_DEVICE_FLOW_UNAVAILABLE,
        status: 400,
        details: { githubError: data.error ?? null },
      });
    }
    const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 900;
    const interval = typeof data.interval === 'number' ? Math.max(1, data.interval) : 5;
    this.deviceSession = {
      clientId,
      deviceCode: data.device_code,
      userCode: data.user_code,
      verificationUri: typeof data.verification_uri === 'string' ? data.verification_uri : 'https://github.com/login/device',
      interval,
      expiresAt: Date.now() + expiresIn * 1000,
    };
    return {
      userCode: data.user_code,
      verificationUri: this.deviceSession.verificationUri,
      expiresIn,
      interval,
    };
  }

  async pollDeviceFlow(): Promise<GithubDevicePollResult> {
    const session = this.deviceSession;
    if (!session) {
      return { status: 'error', message: 'No device login is in progress. Start the device flow first.', interval: null, login: null };
    }
    if (Date.now() > session.expiresAt) {
      this.deviceSession = null;
      return { status: 'expired', message: 'The device code expired. Start the login again.', interval: null, login: null };
    }
    const res = await this.githubResponse<Record<string, unknown>>('', '/login/oauth/access_token', {
      method: 'POST',
      oauth: true,
      timeoutMs: 12_000,
      body: {
        client_id: session.clientId,
        device_code: session.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      },
    });
    const data = res?.data ?? {};
    if (typeof data.access_token === 'string' && data.access_token) {
      const token = data.access_token;
      const scopeFromToken = typeof data.scope === 'string' ? data.scope.split(',').map((s) => s.trim()).filter(Boolean) : [];
      const userRes = await this.githubResponse<Record<string, unknown>>(token, '/user', { timeoutMs: 12_000 });
      const user = this.mapUser(userRes?.data ?? {});
      const headerScopes = (userRes?.headers.get('x-oauth-scopes') ?? '')
        .split(',')
        .map((scope) => scope.trim())
        .filter(Boolean);
      await this.secrets.set(GITHUB_TOKEN_SECRET, token);
      await this.setMeta({
        login: user.login,
        id: user.id,
        name: user.name,
        avatarUrl: user.avatarUrl,
        htmlUrl: user.htmlUrl,
        tokenType: 'oauth',
        connectedAt: nowIso(),
        scopes: headerScopes.length > 0 ? headerScopes : scopeFromToken,
      });
      this.deviceSession = null;
      this.repoCache = null;
      await this.activity.record({ type: 'github.connected', entityType: 'integration', entityId: 'github', summary: `Connected GitHub account @${user.login} with device login` });
      return { status: 'success', message: `Connected as @${user.login}.`, interval: null, login: user.login };
    }
    const error = typeof data.error === 'string' ? data.error : 'unknown_error';
    const description = typeof data.error_description === 'string' ? data.error_description : null;
    if (error === 'authorization_pending') return { status: 'pending', message: description ?? 'Waiting for authorization in the browser.', interval: session.interval, login: null };
    if (error === 'slow_down') {
      session.interval += 5;
      return { status: 'slow_down', message: description ?? 'Polling too quickly; interval increased.', interval: session.interval, login: null };
    }
    if (error === 'expired_token') {
      this.deviceSession = null;
      return { status: 'expired', message: description ?? 'The device code expired. Start the login again.', interval: null, login: null };
    }
    if (error === 'access_denied') {
      this.deviceSession = null;
      return { status: 'denied', message: description ?? 'The user denied the authorization request.', interval: null, login: null };
    }
    this.logger.warn(`GitHub device flow error: ${error}`);
    return { status: 'error', message: description ?? `GitHub returned an error: ${error}`, interval: null, login: null, };
  }

  async cancelDeviceFlow(): Promise<{ ok: boolean }> {
    this.deviceSession = null;
    return { ok: true };
  }

  /* -------------------------------- Disconnect ------------------------------ */

  async disconnect(): Promise<ReturnType<GithubService['getStatus']>> {
    await this.secrets.delete(GITHUB_TOKEN_SECRET);
    await this.setMeta(null);
    this.repoCache = null;
    this.deviceSession = null;
    await this.activity.record({ type: 'github.disconnected', entityType: 'integration', entityId: 'github', summary: 'Disconnected GitHub account' });
    return this.getStatus();
  }

  /* ---------------------------------- Repos --------------------------------- */

  private mapRepo(raw: Record<string, unknown>): GithubRepo {
    const owner = (raw.owner ?? {}) as Record<string, unknown>;
    const license = raw.license as Record<string, unknown> | null | undefined;
    const permissions = (raw.permissions ?? {}) as Record<string, unknown>;
    const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);
    const num = (value: unknown): number => (typeof value === 'number' ? value : 0);
    return parseOrThrow(
      GithubRepoSchema,
      {
        githubId: num(raw.id),
        owner: String(owner.login ?? 'unknown'),
        name: String(raw.name ?? 'unknown'),
        fullName: String(raw.full_name ?? `${owner.login ?? 'unknown'}/${raw.name ?? 'unknown'}`),
        private: Boolean(raw.private),
        defaultBranch: String(raw.default_branch ?? 'main'),
        htmlUrl: String(raw.html_url ?? `https://github.com/${owner.login ?? 'unknown'}/${raw.name ?? 'unknown'}`),
        description: str(raw.description),
        language: str(raw.language),
        stars: num(raw.stargazers_count),
        forks: num(raw.forks_count),
        openIssues: num(raw.open_issues_count),
        watchers: num(raw.subscribers_count ?? raw.watchers_count),
        pushedAt: str(raw.pushed_at),
        updatedAt: str(raw.updated_at),
        createdAt: str(raw.created_at),
        archived: Boolean(raw.archived),
        topics: Array.isArray(raw.topics) ? raw.topics.map(String) : [],
        license: str(license?.spdx_id) ?? str(license?.name),
        homepage: str(raw.homepage),
        permissions: {
          admin: typeof permissions.admin === 'boolean' ? permissions.admin : undefined,
          push: typeof permissions.push === 'boolean' ? permissions.push : undefined,
          pull: typeof permissions.pull === 'boolean' ? permissions.pull : undefined,
        },
        fetchedAt: nowIso(),
      },
      'Unexpected GitHub repository payload',
    );
  }

  async fetchRepository(owner: string, name: string): Promise<GithubRepo> {
    assertRepoSegments(owner, name);
    const { token } = await this.requireToken();
    const res = await this.githubResponse<Record<string, unknown>>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`);
    return this.mapRepo(res?.data ?? {});
  }

  /** How many minutes of cached repository listings are considered fresh. */
  async listRepositories(options: { search?: string; page?: number; refresh?: boolean } = {}): Promise<GithubRepoListItem[]> {
    const { token, meta } = await this.requireToken();
    const page = options.page && options.page > 0 ? Math.min(options.page, 10) : undefined;
    const cacheFresh = this.repoCache && this.repoCache.login === meta.login && Date.now() - this.repoCache.at < this.repoCacheTtlMs;
    let items: GithubRepoListItem[];
    if (!page && !options.refresh && cacheFresh && this.repoCache) {
      items = this.repoCache.items;
    } else {
      const rawItems: Record<string, unknown>[] = [];
      const pages = page ? [page] : [1, 2, 3];
      for (const pageNumber of pages) {
        const res = await this.githubResponse<Record<string, unknown>[]>(
          token,
          `/user/repos?affiliation=owner,collaborator,organization_member&sort=pushed&direction=desc&per_page=100&page=${pageNumber}`,
        );
        const list = Array.isArray(res?.data) ? res.data : [];
        rawItems.push(...list);
        if (list.length < 100) break;
      }
      const repositories = await this.database.collection<Repository>('repositories').list();
      const byGithubId = new Map<number, string>();
      for (const repo of repositories) if (repo.github) byGithubId.set(repo.github.githubId, repo.id);
      items = rawItems.map((raw) => {
        const owner = (raw.owner ?? {}) as Record<string, unknown>;
        const id = typeof raw.id === 'number' ? raw.id : 0;
        return {
          id,
          fullName: String(raw.full_name ?? ''),
          name: String(raw.name ?? ''),
          owner: String(owner.login ?? ''),
          private: Boolean(raw.private),
          description: typeof raw.description === 'string' ? raw.description : null,
          language: typeof raw.language === 'string' ? raw.language : null,
          defaultBranch: String(raw.default_branch ?? 'main'),
          stars: typeof raw.stargazers_count === 'number' ? raw.stargazers_count : 0,
          forks: typeof raw.forks_count === 'number' ? raw.forks_count : 0,
          openIssues: typeof raw.open_issues_count === 'number' ? raw.open_issues_count : 0,
          pushedAt: typeof raw.pushed_at === 'string' ? raw.pushed_at : null,
          updatedAt: typeof raw.updated_at === 'string' ? raw.updated_at : null,
          htmlUrl: String(raw.html_url ?? ''),
          archived: Boolean(raw.archived),
          importedRepositoryId: byGithubId.get(id) ?? null,
        };
      });
      if (!page) this.repoCache = { login: meta.login, at: Date.now(), items };
    }
    const needle = options.search?.trim().toLowerCase();
    const filtered = needle ? items.filter((item) => `${item.fullName} ${item.description ?? ''} ${item.language ?? ''}`.toLowerCase().includes(needle)) : items;
    // Reflect current imports even when serving cached data.
    const repositories = await this.database.collection<Repository>('repositories').list();
    const byGithubId = new Map<number, string>();
    for (const repo of repositories) if (repo.github) byGithubId.set(repo.github.githubId, repo.id);
    return filtered.map((item) => ({ ...item, importedRepositoryId: byGithubId.get(item.id) ?? null }));
  }

  async listBranches(owner: string, name: string): Promise<GithubBranch[]> {
    assertRepoSegments(owner, name);
    const { token } = await this.requireToken();
    const res = await this.githubResponse<Record<string, unknown>[]>(token, `/repos/${owner}/${name}/branches?per_page=100`);
    return (res?.data ?? []).map((raw) => {
      const commit = (raw.commit ?? {}) as Record<string, unknown>;
      return {
        name: String(raw.name ?? ''),
        protected: Boolean(raw.protected),
        sha: String(commit.sha ?? ''),
        commitMessage: null,
        commitDate: null,
      };
    });
  }

  async listCommits(owner: string, name: string, limit = 20): Promise<GithubCommit[]> {
    assertRepoSegments(owner, name);
    const { token } = await this.requireToken();
    const perPage = Math.min(100, Math.max(1, limit));
    const res = await this.githubResponse<Record<string, unknown>[]>(token, `/repos/${owner}/${name}/commits?per_page=${perPage}`);
    return (res?.data ?? []).map((raw) => {
      const commit = (raw.commit ?? {}) as Record<string, unknown>;
      const authorInfo = (commit.author ?? {}) as Record<string, unknown>;
      const committerInfo = (commit.committer ?? {}) as Record<string, unknown>;
      const ghAuthor = (raw.author ?? null) as Record<string, unknown> | null;
      const message = String(commit.message ?? '');
      const sha = String(raw.sha ?? '');
      return {
        sha,
        shortSha: sha.slice(0, 7),
        message,
        subject: message.split('\n')[0] ?? '',
        authorName: String(authorInfo.name ?? committerInfo.name ?? 'unknown'),
        authorLogin: typeof ghAuthor?.login === 'string' ? ghAuthor.login : null,
        authorAvatarUrl: typeof ghAuthor?.avatar_url === 'string' ? ghAuthor.avatar_url : null,
        date: String(authorInfo.date ?? committerInfo.date ?? new Date(0).toISOString()),
        htmlUrl: typeof raw.html_url === 'string' ? raw.html_url : null,
      };
    });
  }

  async listPulls(owner: string, name: string, state: 'open' | 'closed' | 'all' = 'open', limit = 20): Promise<GithubPull[]> {
    assertRepoSegments(owner, name);
    const { token } = await this.requireToken();
    const perPage = Math.min(100, Math.max(1, limit));
    const res = await this.githubResponse<Record<string, unknown>[]>(
      token,
      `/repos/${owner}/${name}/pulls?state=${state}&sort=updated&direction=desc&per_page=${perPage}`,
    );
    return (res?.data ?? []).map((raw) => {
      const user = (raw.user ?? {}) as Record<string, unknown>;
      const head = (raw.head ?? {}) as Record<string, unknown>;
      const base = (raw.base ?? {}) as Record<string, unknown>;
      const labels = Array.isArray(raw.labels) ? (raw.labels as Record<string, unknown>[]).map((label) => String(label.name ?? '')).filter(Boolean) : [];
      const body = typeof raw.body === 'string' ? raw.body.slice(0, 4000) : null;
      return {
        number: typeof raw.number === 'number' ? raw.number : 0,
        title: String(raw.title ?? ''),
        state: raw.state === 'closed' ? 'closed' : 'open',
        draft: Boolean(raw.draft),
        merged: raw.merged_at !== null && raw.merged_at !== undefined,
        author: typeof user.login === 'string' ? user.login : null,
        authorAvatarUrl: typeof user.avatar_url === 'string' ? user.avatar_url : null,
        createdAt: String(raw.created_at ?? ''),
        updatedAt: String(raw.updated_at ?? ''),
        mergedAt: typeof raw.merged_at === 'string' ? raw.merged_at : null,
        closedAt: typeof raw.closed_at === 'string' ? raw.closed_at : null,
        htmlUrl: String(raw.html_url ?? ''),
        head: String(head.ref ?? ''),
        base: String(base.ref ?? ''),
        comments: typeof raw.comments === 'number' ? raw.comments : 0,
        labels,
        body,
      };
    });
  }

  async listIssues(owner: string, name: string, limit = 20): Promise<GithubIssue[]> {
    assertRepoSegments(owner, name);
    const { token } = await this.requireToken();
    const perPage = Math.min(100, Math.max(1, limit));
    const res = await this.githubResponse<Record<string, unknown>[]>(token, `/repos/${owner}/${name}/issues?state=open&sort=updated&direction=desc&per_page=${perPage}`);
    return (res?.data ?? [])
      .filter((raw) => raw.pull_request === undefined)
      .map((raw) => {
        const user = (raw.user ?? {}) as Record<string, unknown>;
        const labels = Array.isArray(raw.labels) ? (raw.labels as Record<string, unknown>[]).map((label) => String(label.name ?? '')).filter(Boolean) : [];
        return {
          number: typeof raw.number === 'number' ? raw.number : 0,
          title: String(raw.title ?? ''),
          state: raw.state === 'closed' ? 'closed' : 'open',
          author: typeof user.login === 'string' ? user.login : null,
          authorAvatarUrl: typeof user.avatar_url === 'string' ? user.avatar_url : null,
          createdAt: String(raw.created_at ?? ''),
          updatedAt: String(raw.updated_at ?? ''),
          closedAt: typeof raw.closed_at === 'string' ? raw.closed_at : null,
          htmlUrl: String(raw.html_url ?? ''),
          labels,
          comments: typeof raw.comments === 'number' ? raw.comments : 0,
          body: typeof raw.body === 'string' ? raw.body.slice(0, 4000) : null,
        };
      });
  }

  async listContributors(owner: string, name: string, limit = 10): Promise<GithubContributor[]> {
    assertRepoSegments(owner, name);
    const { token } = await this.requireToken();
    const perPage = Math.min(100, Math.max(1, limit));
    const res = await this.githubResponse<Record<string, unknown>[]>(token, `/repos/${owner}/${name}/contributors?per_page=${perPage}`);
    return (res?.data ?? []).map((raw) => ({
      login: typeof raw.login === 'string' ? raw.login : null,
      avatarUrl: typeof raw.avatar_url === 'string' ? raw.avatar_url : null,
      htmlUrl: typeof raw.html_url === 'string' ? raw.html_url : null,
      contributions: typeof raw.contributions === 'number' ? raw.contributions : 0,
      type: typeof raw.type === 'string' ? raw.type : null,
    }));
  }
}
