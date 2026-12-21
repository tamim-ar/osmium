'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Badge, Button, Card, EmptyState, ErrorBanner, Input, PageHeader } from '@/components/ui';

interface SyncRecord {
  id: string;
  repositoryName: string;
  action: string;
  status: string;
  summary: string;
  startedAt: string;
}

interface PullAllItemResult {
  repositoryId: string;
  repositoryName: string;
  status: 'pulled' | 'up_to_date' | 'blocked' | 'failed' | 'skipped';
  summary: string;
  detail: string | null;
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
}

export default function SyncPage() {
  const qc = useQueryClient();
  const [scanRoot, setScanRoot] = useState('');
  const history = useQuery({ queryKey: ['sync-history'], queryFn: () => api.get<SyncRecord[]>('/repositories/sync/history') });

  const discover = useMutation({
    mutationFn: () => api.post<Array<{ name: string; path: string }>>('/repositories/discover', { rootPath: scanRoot.trim() }),
  });

  const pullAll = useMutation({
    mutationFn: () => api.post<PullAllResult>('/repositories/sync/pull-all', { confirm: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['sync-history'] });
      void qc.invalidateQueries({ queryKey: ['repositories'] });
    },
  });

  return (
    <div>
      <PageHeader
        title="Sync & Devices"
        description="Safely discover local Git repositories, review sync history, and avoid overwriting uncommitted work."
      />
      {history.isError && <ErrorBanner message={(history.error as Error).message} />}
      {discover.isError && <ErrorBanner message={(discover.error as Error).message} />}
      {pullAll.isError && <ErrorBanner message={(pullAll.error as Error).message} />}

      <Card className="mb-6 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-medium">Pull All Repositories</h2>
            <p className="text-[11px] text-[var(--text-muted)]">
              Fetches remote refs and runs fast-forward-only pulls for every mapped repository. Dirty or diverged repos are skipped safely.
            </p>
          </div>
          <Button onClick={() => pullAll.mutate()} disabled={pullAll.isPending}>
            {pullAll.isPending ? 'Pulling All...' : 'Pull All Repos'}
          </Button>
        </div>
        {pullAll.data && (
          <div className="space-y-2 text-xs">
            <div className="font-medium">
              {pullAll.data.pulled} pulled, {pullAll.data.upToDate} up to date
              {pullAll.data.blocked > 0 ? `, ${pullAll.data.blocked} blocked` : ''}
              {pullAll.data.failed > 0 ? `, ${pullAll.data.failed} failed` : ''}
              {pullAll.data.skipped > 0 ? `, ${pullAll.data.skipped} skipped` : ''}.
            </div>
            {pullAll.data.results.some((r) => r.status !== 'up_to_date' && r.status !== 'skipped') && (
              <ul className="space-y-1">
                {pullAll.data.results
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
          </div>
        )}
      </Card>

      <Card className="mb-6">
        <h2 className="mb-2 text-sm font-medium">Discover Local Repositories</h2>
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!scanRoot.trim()) return;
            discover.mutate();
          }}
        >
          <div className="min-w-64 flex-1">
            <Input value={scanRoot} onChange={(e) => setScanRoot(e.target.value)} placeholder="Directory to scan (e.g. D:\Github)" />
          </div>
          <Button type="submit" disabled={discover.isPending}>Scan Folder</Button>
        </form>
        {discover.data && (
          <div className="mt-3 text-xs text-[var(--text-muted)]">
            Found {discover.data.length} Git repositories.
            <ul className="mt-2 space-y-1">
              {discover.data.map((repo) => (
                <li key={repo.path} className="rounded border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5">
                  <span className="font-medium text-[var(--text)]">{repo.name}</span> — {repo.path}
                </li>
              ))}
            </ul>
          </div>
        )}
      </Card>

      <h2 className="mb-3 text-sm font-medium">Sync History</h2>
      {history.isSuccess && history.data.length === 0 ? (
        <EmptyState title="No sync events yet" description="Map a local repository and run fetch/pull/push to see audit records here." />
      ) : (
        <div className="space-y-2">
          {(history.data ?? []).map((item) => (
            <Card key={item.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div>
                <Badge tone={item.status === 'success' ? 'success' : 'warning'}>{item.action}</Badge>
                <span className="ml-2 font-medium">{item.repositoryName}</span>
                <span className="ml-2 text-[var(--text-muted)]">{item.summary}</span>
              </div>
              <span className="text-[11px] text-[var(--text-muted)]">{new Date(item.startedAt).toLocaleString()}</span>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
