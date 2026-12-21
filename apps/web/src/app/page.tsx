'use client';

import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { api } from '@/lib/api';
import { Badge, Card, ErrorBanner, PageHeader, StatCard } from '@/components/ui';

interface HealthData {
  status: 'ok' | 'degraded';
  version: string;
  uptimeSeconds: number;
  dataDir: string;
  database: { ok: boolean; recoveryIncidents: number; collections: Array<{ name: string; integrity: string; records: number | null }> };
  engine: { status: 'ok' | 'unavailable'; url: string; version: string | null; latencyMs: number | null; error: string | null };
}

interface ActivityEntry {
  id: string;
  type: string;
  entityType: string;
  summary: string;
  createdAt: string;
}

export default function OverviewPage() {
  const health = useQuery({ queryKey: ['health'], queryFn: () => api.get<HealthData>('/health') });
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.get<Array<{ id: string }>>('/projects') });
  const repos = useQuery({ queryKey: ['repositories'], queryFn: () => api.get<Array<{ id: string }>>('/repositories') });
  const defects = useQuery({ queryKey: ['defects'], queryFn: () => api.get<Array<{ id: string; status: string; severity: string }>>('/defects') });
  const environments = useQuery({ queryKey: ['environments'], queryFn: () => api.get<Array<{ id: string; status: string }>>('/environments') });
  const jobs = useQuery({ queryKey: ['jobs'], queryFn: () => api.get<Array<{ id: string; status: string }>>('/jobs') });
  const activity = useQuery({ queryKey: ['activity'], queryFn: () => api.get<ActivityEntry[]>('/activity?limit=12') });

  const openDefects = (defects.data ?? []).filter((d) => !['closed', 'rejected'].includes(d.status));
  const criticalDefects = openDefects.filter((d) => d.severity === 'critical');
  const upEnvs = (environments.data ?? []).filter((e) => e.status === 'up').length;

  return (
    <div>
      <PageHeader
        title="Overview"
        description="Real-time workspace status backed by your local JSON database, NestJS API, and Python engine."
      />

      {health.isError && (
        <ErrorBanner message={`Unable to reach OSMIUM API (${(health.error as Error).message}). Start it with \`node scripts/dev.mjs\`.`} />
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Projects" value={projects.data?.length ?? '—'} hint="Local workspace projects" />
        <StatCard label="Repositories" value={repos.data?.length ?? '—'} hint="GitHub & local mappings" />
        <StatCard
          label="Open Defects"
          value={defects.data ? openDefects.length : '—'}
          hint={defects.data ? `${criticalDefects.length} critical` : undefined}
        />
        <StatCard
          label="Environments Up"
          value={environments.data ? `${upEnvs} / ${environments.data.length}` : '—'}
          hint="Monitored targets"
        />
      </div>

      <div className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-medium">Recent Activity</h2>
            <span className="text-[11px] text-[var(--text-muted)]">Live audit log</span>
          </div>
          {activity.isLoading && <div className="text-xs text-[var(--text-muted)]">Loading activity...</div>}
          {activity.isSuccess && activity.data.length === 0 && (
            <div className="text-xs text-[var(--text-muted)]">No activity recorded yet. Create a project or configure settings to begin.</div>
          )}
          <div className="divide-y divide-[var(--border)]">
            {(activity.data ?? []).map((entry) => (
              <div key={entry.id} className="flex items-center justify-between gap-4 py-2 text-xs">
                <div className="min-w-0 truncate">
                  <Badge tone="neutral">{entry.entityType}</Badge> <span className="ml-2">{entry.summary}</span>
                </div>
                <span className="shrink-0 text-[11px] text-[var(--text-muted)]">
                  {new Date(entry.createdAt).toLocaleString()}
                </span>
              </div>
            ))}
          </div>
        </Card>

        <Card>
          <h2 className="mb-3 text-sm font-medium">System Health</h2>
          <div className="space-y-2.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-[var(--text-muted)]">API Status</span>
              <Badge tone={health.isSuccess ? 'success' : 'danger'}>{health.isSuccess ? 'Online' : 'Offline'}</Badge>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-[var(--text-muted)]">JSON Database</span>
              <Badge tone={health.data?.database?.ok ? 'success' : 'warning'}>
                {health.data?.database?.ok ? `${health.data.database.collections.length} collections OK` : 'Unavailable'}
              </Badge>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-[var(--text-muted)]">Python Engine</span>
              <Badge tone={health.data?.engine?.status === 'ok' ? 'success' : 'warning'}>
                {health.data?.engine?.status === 'ok' ? `Online (${health.data.engine.latencyMs ?? 0}ms)` : 'Offline'}
              </Badge>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-[var(--text-muted)]">Automation Jobs</span>
              <span className="font-medium tabular-nums">{jobs.data?.length ?? '—'}</span>
            </div>
            {health.data?.dataDir && (
              <div className="border-t border-[var(--border)] pt-2 text-[11px] text-[var(--text-muted)]">
                Data Dir: <span className="break-all text-[var(--text)]">{health.data.dataDir}</span>
              </div>
            )}
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <Link href="/projects" className="text-[11px] text-[var(--accent)] hover:underline">Manage Projects</Link>
            <span className="text-[var(--border)]">•</span>
            <Link href="/settings" className="text-[11px] text-[var(--accent)] hover:underline">Settings</Link>
            <span className="text-[var(--border)]">•</span>
            <Link href="/tools" className="text-[11px] text-[var(--accent)] hover:underline">Dev Tools</Link>
          </div>
        </Card>
      </div>
    </div>
  );
}
