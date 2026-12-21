'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Badge, Button, Card, EmptyState, ErrorBanner, Input, PageHeader, Select } from '@/components/ui';

interface Defect {
  id: string;
  code: string;
  title: string;
  severity: string;
  priority: string;
  status: string;
  createdAt: string;
}

export default function DefectsPage() {
  const qc = useQueryClient();
  const [statusFilter, setStatusFilter] = useState('all');
  const [search, setSearch] = useState('');

  const defects = useQuery({ queryKey: ['defects'], queryFn: () => api.get<Defect[]>('/defects') });

  const filtered = (defects.data ?? []).filter((d) => {
    if (statusFilter !== 'all' && d.status !== statusFilter) return false;
    if (search.trim() && !`${d.code} ${d.title}`.toLowerCase().includes(search.toLowerCase())) return false;
    return true;
  });

  const closeDefect = useMutation({
    mutationFn: (id: string) => api.post(`/defects/${id}/status`, { status: 'closed' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['defects'] }),
  });

  return (
    <div>
      <PageHeader title="Defects" description="Track defects with workflow status transitions, severity, and traceability." />
      {defects.isError && <ErrorBanner message={(defects.error as Error).message} />}

      <Card className="mb-4 flex flex-wrap gap-2">
        <div className="min-w-52 flex-1">
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search defects by code or title..." />
        </div>
        <div className="w-44">
          <Select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="all">All statuses</option>
            <option value="new">New</option>
            <option value="open">Open</option>
            <option value="in_progress">In Progress</option>
            <option value="fixed">Fixed</option>
            <option value="retest">Retest</option>
            <option value="reopened">Reopened</option>
            <option value="verified">Verified</option>
            <option value="closed">Closed</option>
            <option value="rejected">Rejected</option>
          </Select>
        </div>
      </Card>

      {filtered.length === 0 ? (
        <EmptyState title="No defects found" description="Try clearing filters or log a defect during QA test execution." />
      ) : (
        <div className="space-y-2">
          {filtered.map((d) => (
            <Card key={d.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div>
                <Badge tone="accent">{d.code}</Badge>
                <span className="ml-2 font-medium">{d.title}</span>
              </div>
              <div className="flex items-center gap-2">
                <Badge tone={d.severity === 'critical' ? 'danger' : d.severity === 'high' ? 'warning' : 'neutral'}>
                  {d.severity}
                </Badge>
                <Badge tone="neutral">{d.status}</Badge>
                {d.status === 'verified' && (
                  <Button variant="secondary" onClick={() => closeDefect.mutate(d.id)}>Close</Button>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
