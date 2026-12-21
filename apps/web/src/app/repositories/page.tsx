'use client';

import { useEffect, useState } from 'react';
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

interface DeviceStartResponse {
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

interface DevicePollResponse {
  status: 'pending' | 'slow_down' | 'success' | 'expired' | 'denied' | 'error';
  message: string | null;
  interval: number | null;
  login: string | null;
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

export default function RepositoriesPage() {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [token, setToken] = useState('');
  const [showPatFallback, setShowPatFallback] = useState(false);
  const [clientId, setClientId] = useState('');
  const [search, setSearch] = useState('');
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [bulkImporting, setBulkImporting] = useState(false);
  const [deviceSession, setDeviceSession] = useState<DeviceStartResponse | null>(null);
  const [deviceMessage, setDeviceMessage] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

  const repos = useQuery({ queryKey: ['repositories'], queryFn: () => api.get<Repo[]>('/repositories') });
  const ghStatus = useQuery({ queryKey: ['github', 'status'], queryFn: () => api.get<GithubStatus>('/integrations/github/status') });
  const ghRepos = useQuery({
    queryKey: ['github', 'repos'],
    queryFn: () => api.get<GithubRepoItem[]>('/integrations/github/repos'),
    enabled: Boolean(ghStatus.data?.connected),
  });

  // Poll GitHub OAuth device flow automatically while waiting for browser sign-in
  useEffect(() => {
    if (!deviceSession) return;
    let active = true;
    let intervalMs = Math.max(2, deviceSession.interval) * 1000;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      if (!active) return;
      try {
        const res = await api.post<DevicePollResponse>('/integrations/github/device/poll', {});
        if (!active) return;
        if (res.status === 'success') {
          setDeviceSession(null);
          setDeviceMessage(`Connected as @${res.login ?? 'github-user'}.`);
          await Promise.all([
            qc.invalidateQueries({ queryKey: ['github'] }),
            qc.invalidateQueries({ queryKey: ['repositories'] }),
          ]);
          return;
        }
        if (res.status === 'expired' || res.status === 'denied' || res.status === 'error') {
          setDeviceSession(null);
          setDeviceMessage(res.message ?? `GitHub login ${res.status}.`);
          return;
        }
        if (res.status === 'slow_down' && res.interval) {
          intervalMs = Math.max(intervalMs, res.interval * 1000);
        }
        setDeviceMessage('Waiting for you to authorize OSMIUM in your browser...');
      } catch (err) {
        if (!active) return;
        setDeviceMessage((err as Error).message);
      }
      timer = setTimeout(() => void poll(), intervalMs);
    };

    timer = setTimeout(() => void poll(), intervalMs);
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [deviceSession, qc]);

  const createLocal = useMutation({
    mutationFn: () => api.post('/repositories', { name: name.trim() }),
    onSuccess: () => {
      setName('');
      void qc.invalidateQueries({ queryKey: ['repositories'] });
    },
  });

  const saveClientId = useMutation({
    mutationFn: () => api.patch('/settings', { github: { clientId: clientId.trim() } }),
    onSuccess: () => {
      setClientId('');
      void qc.invalidateQueries({ queryKey: ['github', 'status'] });
    },
  });

  const startDeviceLogin = useMutation({
    mutationFn: () => api.post<DeviceStartResponse>('/integrations/github/device/start', {}),
    onSuccess: (data) => {
      setDeviceSession(data);
      setCopiedCode(false);
      setDeviceMessage('Enter the code below in the GitHub login page that just opened.');
      try {
        window.open(data.verificationUri, '_blank', 'noopener,noreferrer');
      } catch {
        // user can click the link manually
      }
    },
  });

  const cancelDeviceLogin = useMutation({
    mutationFn: () => api.post('/integrations/github/device/cancel', {}),
    onSuccess: () => {
      setDeviceSession(null);
      setDeviceMessage(null);
    },
  });

  const connectPat = useMutation({
    mutationFn: () => api.post<GithubStatus>('/integrations/github/pat', { token: token.trim() }),
    onSuccess: () => {
      setToken('');
      setShowPatFallback(false);
      setImportStatus(null);
      void qc.invalidateQueries({ queryKey: ['github'] });
    },
  });

  const disconnectGh = useMutation({
    mutationFn: () => api.post('/integrations/github/disconnect?confirm=true', { confirm: true }),
    onSuccess: () => {
      setImportStatus(null);
      setDeviceMessage(null);
      void qc.invalidateQueries({ queryKey: ['github'] });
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

  const copyCode = async () => {
    if (!deviceSession) return;
    try {
      await navigator.clipboard.writeText(deviceSession.userCode);
      setCopiedCode(true);
    } catch {
      setCopiedCode(false);
    }
  };

  const filteredGhRepos = (ghRepos.data ?? []).filter((item) =>
    !search.trim() || item.fullName.toLowerCase().includes(search.toLowerCase()),
  );
  const unimportedCount = (ghRepos.data ?? []).filter((item) => !item.importedRepositoryId).length;
  const anyError = repos.error || ghStatus.error || startDeviceLogin.error || saveClientId.error || connectPat.error || importOne.error || createLocal.error;

  return (
    <div className="space-y-6">
      <PageHeader title="Repositories" description="Sign in with GitHub in your browser to import repositories, or add local repositories." />
      {anyError && <ErrorBanner message={(anyError as Error).message} />}

      <Card className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-medium">GitHub Account</h2>
            <p className="text-[11px] text-[var(--text-muted)]">
              {ghStatus.data?.connected
                ? `Connected as @${ghStatus.data.login} (${ghStatus.data.tokenType ?? 'oauth'}) — stored securely in OS secret store.`
                : 'Sign in using GitHub’s browser OAuth login (Device Flow). No manual token copying needed.'}
            </p>
          </div>
          {ghStatus.data?.connected && (
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" onClick={() => void refreshGhRepos()} disabled={bulkImporting || ghRepos.isFetching}>
                Refresh List
              </Button>
              <Button onClick={() => void importAllGithubRepos()} disabled={bulkImporting || unimportedCount === 0}>
                {bulkImporting ? 'Importing...' : `Import All (${unimportedCount})`}
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  if (window.confirm('Disconnect GitHub and remove the stored authorization?')) disconnectGh.mutate();
                }}
                disabled={bulkImporting}
              >
                Disconnect
              </Button>
            </div>
          )}
        </div>

        {!ghStatus.data?.connected ? (
          <div className="space-y-3">
            {!ghStatus.data?.clientIdConfigured && !deviceSession && (
              <div className="rounded-md border border-[var(--warning)]/40 bg-[var(--warning)]/10 p-3 text-xs space-y-2">
                <div className="font-medium text-[var(--warning)]">One-time setup: GitHub OAuth Client ID</div>
                <p className="text-[11px] text-[var(--text-muted)]">
                  To enable browser sign-in without pasting tokens, create a free GitHub OAuth App (with <strong>Enable Device Flow</strong> checked) at{' '}
                  <a href="https://github.com/settings/developers" target="_blank" rel="noreferrer" className="text-[var(--accent)] underline">
                    github.com/settings/developers
                  </a>{' '}
                  and paste its Client ID once below.
                </p>
                <form
                  className="flex flex-wrap gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!clientId.trim()) return;
                    saveClientId.mutate();
                  }}
                >
                  <div className="min-w-64 flex-1">
                    <Input value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="Ov23li..." required />
                  </div>
                  <Button type="submit" disabled={saveClientId.isPending}>
                    {saveClientId.isPending ? 'Saving...' : 'Save Client ID'}
                  </Button>
                </form>
              </div>
            )}

            {deviceSession ? (
              <div className="rounded-md border border-[var(--accent)]/40 bg-[var(--accent)]/10 p-4 space-y-3 text-xs">
                <div className="font-medium">Finish logging in to GitHub in your browser</div>
                <div className="flex flex-wrap items-center gap-3">
                  <span className="rounded border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 font-mono text-lg font-semibold tracking-widest">
                    {deviceSession.userCode}
                  </span>
                  <Button variant="secondary" onClick={() => void copyCode()}>
                    {copiedCode ? 'Copied!' : 'Copy Code'}
                  </Button>
                  <a
                    href={deviceSession.verificationUri}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center rounded-md bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-hover)]"
                  >
                    Open GitHub Login
                  </a>
                  <Button variant="danger" onClick={() => cancelDeviceLogin.mutate()}>
                    Cancel
                  </Button>
                </div>
                {deviceMessage && <div className="text-[11px] text-[var(--text-muted)]">{deviceMessage}</div>}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  onClick={() => startDeviceLogin.mutate()}
                  disabled={!ghStatus.data?.clientIdConfigured || startDeviceLogin.isPending}
                >
                  {startDeviceLogin.isPending ? 'Starting login...' : 'Log in with GitHub'}
                </Button>
                <button
                  type="button"
                  onClick={() => setShowPatFallback((v) => !v)}
                  className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text)] underline"
                >
                  {showPatFallback ? 'Hide token fallback' : 'Or use a personal access token'}
                </button>
              </div>
            )}

            {deviceMessage && !deviceSession && (
              <div className="text-xs text-[var(--text-muted)]">{deviceMessage}</div>
            )}

            {showPatFallback && (
              <form
                className="flex flex-wrap gap-2 border-t border-[var(--border)] pt-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!token.trim()) return;
                  connectPat.mutate();
                }}
              >
                <div className="min-w-64 flex-1">
                  <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="ghp_... or github_pat_..." required />
                </div>
                <Button type="submit" variant="secondary" disabled={connectPat.isPending}>
                  Connect with Token
                </Button>
              </form>
            )}
          </div>
        ) : (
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
        <h2 className="mb-3 text-sm font-medium">Imported Repositories ({repos.data?.length ?? 0})</h2>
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
