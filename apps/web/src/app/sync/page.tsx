'use client';

import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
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

export default function SyncPage() {
  const [scanRoot, setScanRoot] = useState('');
  const history = useQuery({ queryKey: ['sync-history'], queryFn: () => api.get<SyncRecord[]>('/repositories/sync/history') });

  const discover = useMutation({
    mutationFn: () => api.post<Array<{ name: string; path: string }>>('/repositories/discover', { rootPath: scanRoot.trim() }),
  });

  return (
    <div>
      <PageHeader
        title="Sync & Devices"
        description="Safely discover local Git repositories, review sync history, and avoid overwriting uncommitted work."
      />
      {history.isError && <ErrorBanner message={(history.error as Error).message} />}
      {discover.isError && <ErrorBanner message={(discover.error as Error).message} />}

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
