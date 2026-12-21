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
  pulled: number;
  upToDate: number;
  blocked: number;
  failed: number;
  skipped: number;
  results: PullAllItemResult[];
  finishedAt: string;
}

export default function RepositoriesPage() {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [search, setSearch] = useState('');
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [bulkImporting, setBulkImporting] = useState(false);
  const [pullAllResult, setPullAllResult] = useState<PullAllResult | null>(null);

  const repos = useQuery({ queryKey: ['repositories'], queryFn: () => api.get<Repo[]>('/repositories') });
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
    const fresh = await api.get<GithubRepoItem[]>('/integrations/github/repos?refresh=true');
    qc.setQueryData(['github', 'repos'], fresh);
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
    mutationFn: () => api.post<PullAllResult>('/repositories/sync/pull-all', { confirm: true }),
    onSuccess: (data) => {
      setPullAllResult(data);
      void qc.invalidateQueries({ queryKey: ['repositories'] });
      void qc.invalidateQueries({ queryKey: ['sync-history'] });
    },
  });

  const filteredGhRepos = (ghRepos.data ?? []).filter((item) =>
    !search.trim() || item.fullName.toLowerCase().includes(search.toLowerCase()),
  );
  const unimportedCount = (ghRepos.data ?? []).filter((item) => !item.importedRepositoryId).length;
  const mappedCount = (repos.data ?? []).filter((repo) => Boolean(repo.local)).length;
  const anyError = repos.error || ghStatus.error || importOne.error || createLocal.error || pullAll.error;

  return (
    <div className="space-y-6">
      <PageHeader title="Repositories" description="Import repositories from your connected GitHub account, add local repositories, or pull all mapped repos." />
      {anyError && <ErrorBanner message={(anyError as Error).message} />}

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
              <Button variant="secondary" onClick={() => void refreshGhRepos()} disabled={bulkImporting || ghRepos.isFetching}>
                Refresh List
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
          <Button
            variant="secondary"
            disabled={pullAll.isPending || mappedCount === 0}
            onClick={() => pullAll.mutate()}
          >
            {pullAll.isPending ? 'Pulling All...' : `Pull All (${mappedCount})`}
          </Button>
        </div>
        {pullAllResult && (
          <Card className="mb-3 space-y-2 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-medium">
                Pull All complete: {pullAllResult.pulled} pulled, {pullAllResult.upToDate} up to date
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
                <div className="text-right text-xs text-[var(--text-muted)]">
                  <div>Branch: <span className="text-[var(--text)]">{repo.local?.branch ?? repo.github?.defaultBranch ?? '—'}</span></div>
                  {repo.local && (
                    <div className="mt-0.5 tabular-nums">
                      ↑{repo.local.ahead} ↓{repo.local.behind}
                    </div>
                  )}
                </div>
              </Card>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
