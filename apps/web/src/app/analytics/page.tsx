'use client';

import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Card, ErrorBanner, PageHeader, StatCard } from '@/components/ui';

export default function AnalyticsPage() {
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.get<Array<{ id: string }>>('/projects') });
  const repos = useQuery({ queryKey: ['repositories'], queryFn: () => api.get<Array<{ id: string }>>('/repositories') });
  const defects = useQuery({ queryKey: ['defects'], queryFn: () => api.get<Array<{ status: string; severity: string }>>('/defects') });
  const runs = useQuery({ queryKey: ['qa', 'runs'], queryFn: () => api.get<Array<{ status: string }>>('/qa/runs') });

  const error = projects.error || repos.error || defects.error || runs.error;
  const bySeverity = (defects.data ?? []).reduce<Record<string, number>>((acc, d) => {
    acc[d.severity] = (acc[d.severity] ?? 0) + 1;
    return acc;
  }, {});

  return (
    <div>
      <PageHeader title="Analytics" description="Metrics computed strictly from your local JSON database records." />
      {error && <ErrorBanner message={(error as Error).message} />}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Projects" value={projects.data?.length ?? '—'} />
        <StatCard label="Repositories" value={repos.data?.length ?? '—'} />
        <StatCard label="Test Runs" value={runs.data?.length ?? '—'} />
        <StatCard label="Total Defects" value={defects.data?.length ?? '—'} />
      </div>

      <Card className="mt-6">
        <h2 className="mb-3 text-sm font-medium">Defects by Severity</h2>
        {Object.keys(bySeverity).length === 0 ? (
          <div className="text-xs text-[var(--text-muted)]">No defects recorded yet.</div>
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {Object.entries(bySeverity).map(([sev, count]) => (
              <div key={sev} className="rounded border border-[var(--border)] bg-[var(--bg)] p-3">
                <div className="text-[11px] uppercase text-[var(--text-muted)]">{sev}</div>
                <div className="mt-1 text-xl font-semibold tabular-nums">{count}</div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
