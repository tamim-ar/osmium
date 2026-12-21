'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Badge, Button, Card, ErrorBanner, Input, PageHeader } from '@/components/ui';

interface SettingsDoc {
  workspaceName: string;
  theme: 'dark' | 'light' | 'system';
  repositories?: { defaultRoot: string };
  engine: { url: string; requestTimeoutMs: number };
  database: { backupRetention: number; minBackupIntervalMs: number };
  ai: { defaultModel: string; redactionEnabled: boolean };
}

interface DbStatus {
  ok: boolean;
  dataDir: string;
  backupDir: string;
  totalSizeBytes: number;
  recoveryIncidents: number;
  collections: Array<{ name: string; integrity: string; records: number | null; backupCount: number }>;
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

export default function SettingsPage() {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api.get<SettingsDoc>('/settings') });
  const dbStatus = useQuery({ queryKey: ['database', 'status'], queryFn: () => api.get<DbStatus>('/database/status') });
  const ghStatus = useQuery({ queryKey: ['github', 'status'], queryFn: () => api.get<GithubStatus>('/integrations/github/status') });

  const [workspaceName, setWorkspaceName] = useState('');
  const [engineUrl, setEngineUrl] = useState('');
  const [defaultReposRoot, setDefaultReposRoot] = useState('');
  const [aiKey, setAiKey] = useState('');
  const [resetPhrase, setResetPhrase] = useState('');
  const [resetDone, setResetDone] = useState<string | null>(null);
  const [token, setToken] = useState('');
  const [showPatFallback, setShowPatFallback] = useState(false);
  const [clientId, setClientId] = useState('');
  const [deviceSession, setDeviceSession] = useState<DeviceStartResponse | null>(null);
  const [deviceMessage, setDeviceMessage] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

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

  useEffect(() => {
    if (settings.data) {
      setWorkspaceName(settings.data.workspaceName);
      setEngineUrl(settings.data.engine.url);
      setDefaultReposRoot(settings.data.repositories?.defaultRoot ?? '');
    }
  }, [settings.data]);

  const saveSettings = useMutation({
    mutationFn: () =>
      api.patch('/settings', {
        workspaceName: workspaceName.trim(),
        engine: { url: engineUrl.trim() },
        repositories: { defaultRoot: defaultReposRoot.trim() },
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['settings'] }),
  });

  const saveAiKey = useMutation({
    mutationFn: () => api.put('/ai/key', { apiKey: aiKey.trim() }),
    onSuccess: () => {
      setAiKey('');
      void qc.invalidateQueries({ queryKey: ['ai', 'status'] });
      void qc.invalidateQueries({ queryKey: ['settings'] });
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
      void qc.invalidateQueries({ queryKey: ['github'] });
    },
  });

  const disconnectGh = useMutation({
    mutationFn: () => api.post('/integrations/github/disconnect?confirm=true', { confirm: true }),
    onSuccess: () => {
      setDeviceMessage(null);
      void qc.invalidateQueries({ queryKey: ['github'] });
    },
  });

  const copyCode = async () => {
    if (!deviceSession) return;
    try {
      await navigator.clipboard.writeText(deviceSession.userCode);
      setCopiedCode(true);
    } catch {
      setCopiedCode(false);
    }
  };

  const createBackup = useMutation({
    mutationFn: () => api.post('/database/backups', { reason: 'manual-ui' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['database', 'status'] }),
  });

  const factoryReset = useMutation({
    mutationFn: () => api.post<{ ok: true; secretsDeleted: number; collectionsReset: number }>('/settings/factory-reset', { confirmationText: resetPhrase.trim() }),
    onSuccess: (res) => {
      setResetPhrase('');
      setAiKey('');
      setResetDone(`Device wiped: removed ${res.secretsDeleted} stored credential(s) and reset ${res.collectionsReset} collection(s).`);
      try {
        window.localStorage.clear();
        window.sessionStorage.clear();
      } catch {
        // ignore storage errors
      }
      qc.clear();
      void qc.invalidateQueries();
    },
  });

  return (
    <div className="space-y-6">
      <PageHeader title="Settings" description="Manage workspace preferences, secure credentials, and local JSON database backups." />
      {settings.isError && <ErrorBanner message={(settings.error as Error).message} />}

      <Card className="space-y-3">
        <h2 className="text-sm font-medium">Workspace &amp; Engine</h2>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div>
            <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Workspace Name</label>
            <Input value={workspaceName} onChange={(e) => setWorkspaceName(e.target.value)} />
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Python Engine URL</label>
            <Input value={engineUrl} onChange={(e) => setEngineUrl(e.target.value)} />
          </div>
          <div className="md:col-span-2">
            <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Default Repositories Root</label>
            <Input
              value={defaultReposRoot}
              onChange={(e) => setDefaultReposRoot(e.target.value)}
              placeholder="Defaults to one folder above the OSMIUM repository"
            />
            <p className="mt-1 text-[11px] text-[var(--text-muted)]">
              Changing this folder automatically moves or remaps existing repositories into the new directory (excluding the running OSMIUM app folder). Leave blank to reset to one directory above OSMIUM.
            </p>
          </div>
        </div>
        <Button onClick={() => saveSettings.mutate()} disabled={saveSettings.isPending}>
          {saveSettings.isPending ? 'Saving...' : 'Save Settings'}
        </Button>
      </Card>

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
            <Button
              variant="danger"
              onClick={() => {
                if (window.confirm('Disconnect GitHub and remove the stored authorization?')) disconnectGh.mutate();
              }}
              disabled={disconnectGh.isPending}
            >
              Disconnect
            </Button>
          )}
        </div>

        {(ghStatus.error || saveClientId.error || startDeviceLogin.error || connectPat.error || disconnectGh.error) && (
          <ErrorBanner
            message={
              ((ghStatus.error || saveClientId.error || startDeviceLogin.error || connectPat.error || disconnectGh.error) as Error)
                .message
            }
          />
        )}

        {!ghStatus.data?.connected ? (
          <div className="space-y-3">
            {!ghStatus.data?.clientIdConfigured && !deviceSession && (
              <div className="space-y-2 rounded-md border border-[var(--warning)]/40 bg-[var(--warning)]/10 p-3 text-xs">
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
              <div className="space-y-3 rounded-md border border-[var(--accent)]/40 bg-[var(--accent)]/10 p-4 text-xs">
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
                  className="text-[11px] text-[var(--text-muted)] underline hover:text-[var(--text)]"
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
        ) : deviceMessage ? (
          <div className="text-xs text-[var(--text-muted)]">{deviceMessage}</div>
        ) : null}
      </Card>

      <Card className="space-y-3">
        <h2 className="text-sm font-medium">Secure Credentials (OS Secret Store)</h2>
        <p className="text-xs text-[var(--text-muted)]">
          API keys are never stored in plain-text JSON database files. Saving here writes directly to the backend secret store.
        </p>
        <div className="flex flex-wrap gap-2">
          <div className="min-w-64 flex-1">
            <Input type="password" value={aiKey} onChange={(e) => setAiKey(e.target.value)} placeholder="AI API key" />
          </div>
          <Button onClick={() => saveAiKey.mutate()} disabled={!aiKey.trim() || saveAiKey.isPending}>
            {saveAiKey.isPending ? 'Saving...' : 'Save API Key'}
          </Button>
        </div>
      </Card>

      <Card className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-medium">JSON Database Diagnostics</h2>
            {dbStatus.data && (
              <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                {dbStatus.data.collections.length} collections • {(dbStatus.data.totalSizeBytes / 1024).toFixed(1)} KB • Recovery incidents: {dbStatus.data.recoveryIncidents}
              </div>
            )}
          </div>
          <Button variant="secondary" onClick={() => createBackup.mutate()} disabled={createBackup.isPending}>
            {createBackup.isPending ? 'Backing up...' : 'Create Backup Now'}
          </Button>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {(dbStatus.data?.collections ?? []).map((col) => (
            <Badge key={col.name} tone={col.integrity === 'ok' ? 'success' : 'warning'}>
              {col.name}: {col.records ?? 'doc'}
            </Badge>
          ))}
        </div>
      </Card>

      <Card className="space-y-3 border-[var(--danger)]/40">
        <div>
          <h2 className="text-sm font-semibold text-[var(--danger)]">Danger Zone — Wipe All Data From This Device</h2>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            Use this before leaving or handing off this device. It permanently removes your GitHub login token, AI API key,
            all stored credentials, all imported repositories, projects, QA data, defects, AI conversations, backups, logs,
            attachments, and resets settings back to defaults.
          </p>
        </div>
        {factoryReset.isError && <ErrorBanner message={(factoryReset.error as Error).message} />}
        {resetDone && (
          <div className="rounded-md border border-[var(--success)]/40 bg-[var(--success)]/10 px-3 py-2 text-xs text-[var(--success)]">
            {resetDone}
          </div>
        )}
        <div className="space-y-2">
          <label className="block text-[11px] text-[var(--text-muted)]">
            Type <span className="font-mono font-semibold text-[var(--text)]">RESET OSMIUM</span> to confirm:
          </label>
          <div className="flex flex-wrap gap-2">
            <div className="min-w-64 flex-1">
              <Input
                value={resetPhrase}
                onChange={(e) => setResetPhrase(e.target.value)}
                placeholder="RESET OSMIUM"
                autoComplete="off"
              />
            </div>
            <Button
              variant="danger"
              disabled={resetPhrase.trim() !== 'RESET OSMIUM' || factoryReset.isPending}
              onClick={() => factoryReset.mutate()}
            >
              {factoryReset.isPending ? 'Wiping...' : 'Reset & Wipe Device'}
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}
