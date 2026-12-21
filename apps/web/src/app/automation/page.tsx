'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Badge, Button, Card, EmptyState, ErrorBanner, PageHeader } from '@/components/ui';

interface Job {
  id: string;
  name: string;
  kind: string;
  status: string;
  isolation?: string;
  createdAt: string;
}

export default function AutomationPage() {
  const qc = useQueryClient();
  const jobs = useQuery({ queryKey: ['jobs'], queryFn: () => api.get<Job[]>('/jobs') });

  const cancelJob = useMutation({
    mutationFn: (id: string) => api.post(`/jobs/${id}/cancel`, {}),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['jobs'] }),
  });

  return (
    <div>
      <PageHeader
        title="Test Automation"
        description="Orchestrate isolated Pytest, Playwright, HTTPX API, and Appium worker jobs via the Python engine."
      />
      {jobs.isError && <ErrorBanner message={(jobs.error as Error).message} />}

      {jobs.isSuccess && jobs.data.length === 0 ? (
        <EmptyState
          title="No automation jobs recorded"
          description="Submit Pytest, Playwright, or API collection runs through the OSMIUM API once the Python engine is online."
        />
      ) : (
        <div className="space-y-2">
          {(jobs.data ?? []).map((job) => (
            <Card key={job.id} className="flex flex-wrap items-center justify-between gap-3 text-xs">
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-semibold">{job.name}</span>
                  <Badge tone="accent">{job.kind}</Badge>
                  <Badge tone={job.status === 'succeeded' ? 'success' : job.status === 'failed' ? 'danger' : 'warning'}>
                    {job.status}
                  </Badge>
                </div>
                <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                  Isolation: {job.isolation ?? 'auto'} • {new Date(job.createdAt).toLocaleString()}
                </div>
              </div>
              {['queued', 'running'].includes(job.status) && (
                <Button variant="danger" onClick={() => cancelJob.mutate(job.id)}>Cancel</Button>
              )}
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
