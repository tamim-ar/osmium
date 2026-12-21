'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Badge, Button, Card, ErrorBanner, Input, PageHeader } from '@/components/ui';

interface SettingsDoc {
  workspaceName: string;
  theme: 'dark' | 'light' | 'system';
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

export default function SettingsPage() {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api.get<SettingsDoc>('/settings') });
  const dbStatus = useQuery({ queryKey: ['database', 'status'], queryFn: () => api.get<DbStatus>('/database/status') });

  const [workspaceName, setWorkspaceName] = useState('');
  const [engineUrl, setEngineUrl] = useState('');
  const [aiKey, setAiKey] = useState('');
  const [resetPhrase, setResetPhrase] = useState('');
  const [resetDone, setResetDone] = useState<string | null>(null);

  useEffect(() => {
    if (settings.data) {
      setWorkspaceName(settings.data.workspaceName);
      setEngineUrl(settings.data.engine.url);
    }
  }, [settings.data]);

  const saveSettings = useMutation({
    mutationFn: () => api.patch('/settings', { workspaceName: workspaceName.trim(), engine: { url: engineUrl.trim() } }),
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
        </div>
        <Button onClick={() => saveSettings.mutate()} disabled={saveSettings.isPending}>
          {saveSettings.isPending ? 'Saving...' : 'Save Settings'}
        </Button>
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
