'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Badge, Button, Card, EmptyState, ErrorBanner, Input, PageHeader } from '@/components/ui';

interface Repo {
  id: string;
  name: string;
  origin: string;
  github?: { fullName: string; defaultBranch: string; private: boolean; htmlUrl: string } | null;
  local?: { path: string; branch: string | null; dirty: boolean; ahead: number; behind: number } | null;
}

interface GithubStatus {
  connected: boolean;
  login: string | null;
  name: string | null;
  tokenType: string | null;
  clientIdConfigured: boolean;
  clientIdSource: 'settings' | 'environment' | 'none';
}

interface GithubRepoItem {
  id: number;
  fullName: string;
  name: string;
  private: boolean;
  description: string | null;
  language: string | null;
  defaultBranch: string;
  importedRepositoryId: string | null;
}

interface PullAllItemResult {
  repositoryId: string;
  repositoryName: string;
  localPath: string | null;
  branch: string | null;
  status: 'pulled' | 'up_to_date' | 'blocked' | 'failed' | 'skipped';
  summary: string;
  detail: string | null;
  behind: number;
}

interface PullAllResult {
  total: number;
  mapped: number;
  importedNew?: number;
  clonedMissing?: number;
  mappedExisting?: number;
  pulled: number;
  upToDate: number;
  blocked: number;
  failed: number;
  skipped: number;
  warnings?: string[];
  results: PullAllItemResult[];
  finishedAt: string;
}

interface CloneItemResult {
  repositoryId: string;
  repositoryName: string;
  githubFullName: string | null;
  localPath: string | null;
  status: 'cloned' | 'mapped_existing' | 'already_mapped' | 'failed' | 'skipped';
  summary: string;
  detail: string | null;
}

interface CloneAllResult {
  root: string;
  total: number;
  cloned: number;
  mappedExisting: number;
  alreadyMapped: number;
  failed: number;
  skipped: number;
  results: CloneItemResult[];
  finishedAt: string;
}

interface SettingsSummary {
  repositories?: { defaultRoot: string };
}

export default function RepositoriesPage() {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [search, setSearch] = useState('');
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [bulkImporting, setBulkImporting] = useState(false);
  const [pullAllResult, setPullAllResult] = useState<PullAllResult | null>(null);
  const [cloneAllResult, setCloneAllResult] = useState<CloneAllResult | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [refreshingGh, setRefreshingGh] = useState(false);
  const [cloningId, setCloningId] = useState<string | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);

  const repos = useQuery({ queryKey: ['repositories'], queryFn: () => api.get<Repo[]>('/repositories') });
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api.get<SettingsSummary>('/settings') });
  const ghStatus = useQuery({ queryKey: ['github', 'status'], queryFn: () => api.get<GithubStatus>('/integrations/github/status') });
  const ghRepos = useQuery({
    queryKey: ['github', 'repos'],
    queryFn: () => api.get<GithubRepoItem[]>('/integrations/github/repos'),
    enabled: Boolean(ghStatus.data?.connected),
  });

  const createLocal = useMutation({
    mutationFn: () => api.post('/repositories', { name: name.trim() }),
    onSuccess: () => {
      setName('');
      void qc.invalidateQueries({ queryKey: ['repositories'] });
    },
  });

  const importOne = useMutation({
    mutationFn: (item: GithubRepoItem) =>
      api.post('/repositories', {
        name: item.name,
        description: item.description ?? undefined,
        githubFullName: item.fullName,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['repositories'] });
      void qc.invalidateQueries({ queryKey: ['github', 'repos'] });
    },
  });

  const refreshGhRepos = async () => {
    setImportStatus(null);
    setRefreshError(null);
    setRefreshingGh(true);
    try {
      const fresh = await api.get<GithubRepoItem[]>('/integrations/github/repos?refresh=true');
      qc.setQueryData(['github', 'repos'], fresh);
    } catch (err) {
      setRefreshError((err as Error).message || 'Could not reach GitHub. Check your network connection and try again.');
    } finally {
      setRefreshingGh(false);
    }
  };

  const importAllGithubRepos = async () => {
    const items = (ghRepos.data ?? []).filter((item) => !item.importedRepositoryId);
    if (items.length === 0) {
      setImportStatus('All visible GitHub repositories are already imported.');
      return;
    }
    setBulkImporting(true);
    let ok = 0;
    let failed = 0;
    try {
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i] as GithubRepoItem;
        setImportStatus(`Importing ${i + 1} / ${items.length}: ${item.fullName}...`);
        try {
          await api.post('/repositories', {
            name: item.name,
            description: item.description ?? undefined,
            githubFullName: item.fullName,
          });
          ok += 1;
        } catch {
          failed += 1;
        }
      }
      setImportStatus(`Imported ${ok} repositories${failed > 0 ? `, ${failed} failed` : ''}.`);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['repositories'] }),
        qc.invalidateQueries({ queryKey: ['github', 'repos'] }),
      ]);
    } finally {
      setBulkImporting(false);
    }
  };

  const pullAll = useMutation({
    mutationFn: () =>
      api.post<PullAllResult>('/repositories/sync/pull-all', {
        confirm: true,
        syncGithubImports: true,
        cloneMissing: true,
      }),
    onSuccess: (data) => {
      setPullAllResult(data);
      void qc.invalidateQueries({ queryKey: ['repositories'] });
      void qc.invalidateQueries({ queryKey: ['github', 'repos'] });
      void qc.invalidateQueries({ queryKey: ['sync-history'] });
    },
  });

  const cloneAll = useMutation({
    mutationFn: () => api.post<CloneAllResult>('/repositories/clone-all', { reuseExisting: true }),
    onSuccess: (data) => {
      setCloneAllResult(data);
      void qc.invalidateQueries({ queryKey: ['repositories'] });
      void qc.invalidateQueries({ queryKey: ['sync-history'] });
    },
  });

  const cloneOne = useMutation({
    mutationFn: (repoId: string) => {
      setCloningId(repoId);
      setActionNotice(null);
      return api.post<{ repository: Repo; result: CloneItemResult }>(`/repositories/${repoId}/clone`, { reuseExisting: true });
    },
    onSuccess: (data) => {
      setActionNotice(`${data.result.repositoryName}: ${data.result.summary}`);
      void qc.invalidateQueries({ queryKey: ['repositories'] });
      void qc.invalidateQueries({ queryKey: ['sync-history'] });
    },
    onSettled: () => setCloningId(null),
  });

  const openVsCode = useMutation({
    mutationFn: (repo: Repo) => {
      setOpeningId(repo.id);
      setActionNotice(null);
      return api.post<{ opened: true; path: string }>(`/repositories/${repo.id}/open-vscode`, {});
    },
    onSuccess: (data) => {
      setActionNotice(`Opened ${data.path} in VS Code.`);
    },
    onSettled: () => setOpeningId(null),
  });

  const filteredGhRepos = (ghRepos.data ?? []).filter((item) =>
    !search.trim() || item.fullName.toLowerCase().includes(search.toLowerCase()),
  );
  const unimportedCount = (ghRepos.data ?? []).filter((item) => !item.importedRepositoryId).length;
  const mappedCount = (repos.data ?? []).filter((repo) => Boolean(repo.local)).length;
  const unmappedGithubCount = (repos.data ?? []).filter((repo) => repo.origin === 'github' && !repo.local).length;
  const anyError =
    refreshError
      ? new Error(refreshError)
      : repos.error || ghStatus.error || importOne.error || createLocal.error || pullAll.error || cloneAll.error || cloneOne.error || openVsCode.error;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Repositories"
        description={
          settings.data?.repositories?.defaultRoot
            ? `Import from GitHub, clone to ${settings.data.repositories.defaultRoot}, pull updates, or open in VS Code.`
            : 'Import repositories from your connected GitHub account, clone locally, pull updates, or open in VS Code.'
        }
      />
      {anyError && <ErrorBanner message={(anyError as Error).message} />}
      {actionNotice && (
        <div className="rounded border border-[var(--accent)]/30 bg-[var(--accent)]/10 px-3 py-2 text-xs">{actionNotice}</div>
      )}

      <Card className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-medium">GitHub Import</h2>
            <p className="text-[11px] text-[var(--text-muted)]">
              {ghStatus.data?.connected
                ? `Connected as @${ghStatus.data.login} (${ghStatus.data.tokenType ?? 'oauth'}). Manage your login in Settings.`
                : 'Connect your GitHub account in Settings to browse and import repositories.'}
            </p>
          </div>
          {ghStatus.data?.connected ? (
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" onClick={() => void refreshGhRepos()} disabled={bulkImporting || ghRepos.isFetching || refreshingGh}>
                {refreshingGh ? 'Refreshing...' : 'Refresh List'}
              </Button>
              <Button onClick={() => void importAllGithubRepos()} disabled={bulkImporting || unimportedCount === 0}>
                {bulkImporting ? 'Importing...' : `Import All (${unimportedCount})`}
              </Button>
              <Link
                href="/settings"
                className="inline-flex items-center rounded-md border border-[var(--border)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--bg)]"
              >
                Manage in Settings
              </Link>
            </div>
          ) : (
            <Link
              href="/settings"
              className="inline-flex items-center rounded-md bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-hover)]"
            >
              Log in with GitHub in Settings
            </Link>
          )}
        </div>

        {ghStatus.data?.connected && (
          <div className="space-y-3">
            {importStatus && <div className="rounded border border-[var(--accent)]/30 bg-[var(--accent)]/10 px-3 py-2 text-xs">{importStatus}</div>}
            <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Filter GitHub repositories..." />
            <div className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
              {ghRepos.isLoading && <div className="text-xs text-[var(--text-muted)]">Loading GitHub repositories...</div>}
              {filteredGhRepos.map((item) => (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium">{item.fullName}</span>
                      <Badge tone={item.private ? 'warning' : 'neutral'}>{item.private ? 'private' : 'public'}</Badge>
                      {item.language && <Badge tone="accent">{item.language}</Badge>}
                    </div>
                    {item.description && <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">{item.description}</div>}
                  </div>
                  {item.importedRepositoryId ? (
                    <Badge tone="success">Imported</Badge>
                  ) : (
                    <Button
                      variant="secondary"
                      disabled={bulkImporting || importOne.isPending}
                      onClick={() => importOne.mutate(item)}
                    >
                      Import
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </Card>

      <Card>
        <h2 className="mb-2 text-sm font-medium">Add Local Repository</h2>
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim()) return;
            createLocal.mutate();
          }}
        >
          <div className="min-w-64 flex-1">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Repository name" required />
          </div>
          <Button type="submit" disabled={createLocal.isPending}>Add Local Repository</Button>
        </form>
      </Card>

      <div>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-medium">Imported Repositories ({repos.data?.length ?? 0})</h2>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={cloneAll.isPending || unmappedGithubCount === 0}
              onClick={() => cloneAll.mutate()}
            >
              {cloneAll.isPending ? 'Cloning All...' : `Clone All (${unmappedGithubCount})`}
            </Button>
            <Button
              variant="secondary"
              disabled={pullAll.isPending || cloneAll.isPending || (mappedCount === 0 && unmappedGithubCount === 0 && !ghStatus.data?.connected)}
              onClick={() => pullAll.mutate()}
            >
              {pullAll.isPending ? 'Checking & Pulling...' : `Pull All (${mappedCount})`}
            </Button>
          </div>
        </div>
        {cloneAllResult && (
          <Card className="mb-3 space-y-2 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-medium">
                Clone All complete ({cloneAllResult.root}): {cloneAllResult.cloned} cloned, {cloneAllResult.mappedExisting} mapped existing,{' '}
                {cloneAllResult.alreadyMapped} already mapped
                {cloneAllResult.failed > 0 ? `, ${cloneAllResult.failed} failed` : ''}
                {cloneAllResult.skipped > 0 ? `, ${cloneAllResult.skipped} skipped` : ''}.
              </div>
              <button
                type="button"
                onClick={() => setCloneAllResult(null)}
                className="text-[11px] text-[var(--text-muted)] underline hover:text-[var(--text)]"
              >
                Dismiss
              </button>
            </div>
            {cloneAllResult.results.some((r) => r.status !== 'already_mapped' && r.status !== 'skipped') && (
              <ul className="max-h-60 space-y-1 overflow-y-auto pr-1">
                {cloneAllResult.results
                  .filter((r) => r.status !== 'already_mapped' && r.status !== 'skipped')
                  .map((r) => (
                    <li key={r.repositoryId} className="rounded border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5">
                      <Badge tone={r.status === 'failed' ? 'danger' : r.status === 'cloned' ? 'success' : 'accent'}>
                        {r.status.replace('_', ' ')}
                      </Badge>
                      <span className="ml-2 font-medium">{r.repositoryName}</span>
                      <span className="ml-2 text-[var(--text-muted)]">{r.detail ?? r.summary}</span>
                    </li>
                  ))}
              </ul>
            )}
          </Card>
        )}
        {pullAllResult && (
          <Card className="mb-3 space-y-2 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-medium">
                Pull All complete:
                {(pullAllResult.importedNew ?? 0) > 0 ? ` ${pullAllResult.importedNew} new imported,` : ''}
                {(pullAllResult.clonedMissing ?? 0) > 0 ? ` ${pullAllResult.clonedMissing} cloned,` : ''}
                {(pullAllResult.mappedExisting ?? 0) > 0 ? ` ${pullAllResult.mappedExisting} mapped existing,` : ''}{' '}
                {pullAllResult.pulled} pulled, {pullAllResult.upToDate} up to date
                {pullAllResult.blocked > 0 ? `, ${pullAllResult.blocked} blocked` : ''}
                {pullAllResult.failed > 0 ? `, ${pullAllResult.failed} failed` : ''}
                {pullAllResult.skipped > 0 ? `, ${pullAllResult.skipped} skipped` : ''}.
              </div>
              <button
                type="button"
                onClick={() => setPullAllResult(null)}
                className="text-[11px] text-[var(--text-muted)] underline hover:text-[var(--text)]"
              >
                Dismiss
              </button>
            </div>
            {(pullAllResult.warnings?.length ?? 0) > 0 && (
              <div className="space-y-1 rounded border border-[var(--warning)]/40 bg-[var(--warning)]/10 px-2.5 py-1.5 text-[11px] text-[var(--warning)]">
                {pullAllResult.warnings?.map((w, i) => (
                  <div key={i}>{w}</div>
                ))}
              </div>
            )}
            {pullAllResult.results.some((r) => r.status !== 'up_to_date' && r.status !== 'skipped') && (
              <ul className="space-y-1">
                {pullAllResult.results
                  .filter((r) => r.status !== 'up_to_date' && r.status !== 'skipped')
                  .map((r) => (
                    <li key={r.repositoryId} className="rounded border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5">
                      <Badge tone={r.status === 'pulled' ? 'success' : r.status === 'blocked' ? 'warning' : 'danger'}>
                        {r.status}
                      </Badge>
                      <span className="ml-2 font-medium">{r.repositoryName}</span>
                      <span className="ml-2 text-[var(--text-muted)]">{r.detail ?? r.summary}</span>
                    </li>
                  ))}
              </ul>
            )}
          </Card>
        )}
        {repos.isSuccess && repos.data.length === 0 ? (
          <EmptyState title="No repositories linked" description="Log in with GitHub above to bulk-import your repositories, or add a local repository." />
        ) : (
          <div className="space-y-3">
            {(repos.data ?? []).map((repo) => (
              <Card key={repo.id} className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold">{repo.name}</span>
                    <Badge tone="accent">{repo.origin}</Badge>
                    {repo.github?.private && <Badge tone="warning">private</Badge>}
                    {repo.local?.dirty && <Badge tone="warning">Uncommitted changes</Badge>}
                  </div>
                  <div className="mt-1 text-xs text-[var(--text-muted)]">
                    {repo.local?.path ?? repo.github?.fullName ?? 'Not mapped to a local folder'}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <div className="text-right text-xs text-[var(--text-muted)]">
                    <div>Branch: <span className="text-[var(--text)]">{repo.local?.branch ?? repo.github?.defaultBranch ?? '—'}</span></div>
                    {repo.local && (
                      <div className="mt-0.5 tabular-nums">
                        ↑{repo.local.ahead} ↓{repo.local.behind}
                      </div>
                    )}
                  </div>
                  {repo.local ? (
                    <Button
                      variant="secondary"
                      disabled={openingId === repo.id}
                      onClick={() => openVsCode.mutate(repo)}
                    >
                      {openingId === repo.id ? 'Opening...' : 'Open in VS Code'}
                    </Button>
                  ) : repo.origin === 'github' ? (
                    <Button
                      variant="secondary"
                      disabled={cloneAll.isPending || cloningId === repo.id}
                      onClick={() => cloneOne.mutate(repo.id)}
                    >
                      {cloningId === repo.id ? 'Cloning...' : 'Clone'}
                    </Button>
                  ) : null}
                </div>
              </Card>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
