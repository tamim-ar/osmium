'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Badge, Button, Card, EmptyState, ErrorBanner, PageHeader } from '@/components/ui';

interface Environment {
  id: string;
  name: string;
  type: string;
  baseUrl: string;
  status: string;
  responseTimeMs?: number | null;
  lastCheckedAt?: string | null;
}

export default function MonitoringPage() {
  const qc = useQueryClient();
  const environments = useQuery({ queryKey: ['environments'], queryFn: () => api.get<Environment[]>('/environments') });

  const checkEnv = useMutation({
    mutationFn: (id: string) => api.post(`/environments/${id}/check`, {}),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['environments'] }),
  });

  return (
    <div>
      <PageHeader title="Monitoring" description="HTTP availability, response times, SSL checks, and environment health history." />
      {environments.isError && <ErrorBanner message={(environments.error as Error).message} />}

      {environments.isSuccess && environments.data.length === 0 ? (
        <EmptyState title="No environments configured" description="Register local, dev, staging, or production environments to run scheduled health checks." />
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {(environments.data ?? []).map((env) => (
            <Card key={env.id} className="space-y-2 text-xs">
              <div className="flex items-start justify-between">
                <div>
                  <div className="text-sm font-semibold">{env.name}</div>
                  <div className="font-mono text-[11px] text-[var(--text-muted)]">{env.baseUrl}</div>
                </div>
                <Badge tone={env.status === 'up' ? 'success' : env.status === 'down' ? 'danger' : 'warning'}>
                  {env.status}
                </Badge>
              </div>
              <div className="flex items-center justify-between border-t border-[var(--border)] pt-2 text-[11px] text-[var(--text-muted)]">
                <span>
                  {env.type} • {env.responseTimeMs != null ? `${env.responseTimeMs}ms` : 'No latency'}
                </span>
                <Button variant="secondary" onClick={() => checkEnv.mutate(env.id)} disabled={checkEnv.isPending}>
                  Run Check
                </Button>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
