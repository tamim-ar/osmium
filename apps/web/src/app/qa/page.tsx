'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Badge, Button, Card, EmptyState, ErrorBanner, PageHeader, StatCard } from '@/components/ui';

type QaTab = 'requirements' | 'plans' | 'suites' | 'cases' | 'runs';

export default function QaPage() {
  const [tab, setTab] = useState<QaTab>('cases');

  const requirements = useQuery({ queryKey: ['qa', 'requirements'], queryFn: () => api.get<Array<{ id: string; code: string; title: string; status: string }>>('/qa/requirements') });
  const plans = useQuery({ queryKey: ['qa', 'plans'], queryFn: () => api.get<Array<{ id: string; name: string; status: string; releaseVersion?: string }>>('/qa/plans') });
  const suites = useQuery({ queryKey: ['qa', 'suites'], queryFn: () => api.get<Array<{ id: string; name: string; testCaseIds?: string[] }>>('/qa/suites') });
  const cases = useQuery({ queryKey: ['qa', 'cases'], queryFn: () => api.get<Array<{ id: string; code: string; title: string; priority: string; type: string }>>('/qa/cases') });
  const runs = useQuery({ queryKey: ['qa', 'runs'], queryFn: () => api.get<Array<{ id: string; code: string; name: string; status: string }>>('/qa/runs') });

  const error = requirements.error || plans.error || suites.error || cases.error || runs.error;

  return (
    <div>
      <PageHeader
        title="QA Management"
        description="Requirements traceability, test plans, reusable suites, test cases, and manual execution runs."
      />
      {error && <ErrorBanner message={(error as Error).message} />}

      <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-5">
        <StatCard label="Requirements" value={requirements.data?.length ?? '—'} />
        <StatCard label="Test Plans" value={plans.data?.length ?? '—'} />
        <StatCard label="Test Suites" value={suites.data?.length ?? '—'} />
        <StatCard label="Test Cases" value={cases.data?.length ?? '—'} />
        <StatCard label="Test Runs" value={runs.data?.length ?? '—'} />
      </div>

      <div className="mb-4 flex flex-wrap gap-2">
        {(['requirements', 'plans', 'suites', 'cases', 'runs'] as QaTab[]).map((key) => (
          <Button key={key} variant={tab === key ? 'primary' : 'secondary'} onClick={() => setTab(key)}>
            {key.charAt(0).toUpperCase() + key.slice(1)}
          </Button>
        ))}
      </div>

      {tab === 'requirements' && (
        (requirements.data ?? []).length === 0 ? (
          <EmptyState title="No requirements yet" description="Create requirements via the API or QA workflows to track coverage." />
        ) : (
          <div className="space-y-2">
            {(requirements.data ?? []).map((r) => (
              <Card key={r.id} className="flex items-center justify-between text-xs">
                <div><Badge tone="accent">{r.code}</Badge> <span className="ml-2 font-medium">{r.title}</span></div>
                <Badge tone="neutral">{r.status}</Badge>
              </Card>
            ))}
          </div>
        )
      )}

      {tab === 'plans' && (
        (plans.data ?? []).length === 0 ? (
          <EmptyState title="No test plans yet" description="Add test plans to organize releases and track execution progress." />
        ) : (
          <div className="space-y-2">
            {(plans.data ?? []).map((p) => (
              <Card key={p.id} className="flex items-center justify-between text-xs">
                <div className="font-medium">{p.name}</div>
                <div className="flex items-center gap-2">
                  {p.releaseVersion && <Badge tone="neutral">{p.releaseVersion}</Badge>}
                  <Badge tone="accent">{p.status}</Badge>
                </div>
              </Card>
            ))}
          </div>
        )
      )}

      {tab === 'suites' && (
        (suites.data ?? []).length === 0 ? (
          <EmptyState title="No test suites yet" description="Group related test cases into regression or smoke suites." />
        ) : (
          <div className="space-y-2">
            {(suites.data ?? []).map((s) => (
              <Card key={s.id} className="flex items-center justify-between text-xs">
                <div className="font-medium">{s.name}</div>
                <Badge tone="neutral">{s.testCaseIds?.length ?? 0} cases</Badge>
              </Card>
            ))}
          </div>
        )
      )}

      {tab === 'cases' && (
        (cases.data ?? []).length === 0 ? (
          <EmptyState title="No test cases yet" description="Author structured test cases with steps, preconditions, and expected results." />
        ) : (
          <div className="space-y-2">
            {(cases.data ?? []).map((c) => (
              <Card key={c.id} className="flex items-center justify-between text-xs">
                <div><Badge tone="accent">{c.code}</Badge> <span className="ml-2 font-medium">{c.title}</span></div>
                <div className="flex items-center gap-2">
                  <Badge tone="neutral">{c.type}</Badge>
                  <Badge tone={c.priority === 'critical' || c.priority === 'high' ? 'warning' : 'neutral'}>{c.priority}</Badge>
                </div>
              </Card>
            ))}
          </div>
        )
      )}

      {tab === 'runs' && (
        (runs.data ?? []).length === 0 ? (
          <EmptyState title="No test runs yet" description="Execute manual or automated test runs to capture results and evidence." />
        ) : (
          <div className="space-y-2">
            {(runs.data ?? []).map((run) => (
              <Card key={run.id} className="flex items-center justify-between text-xs">
                <div><Badge tone="accent">{run.code}</Badge> <span className="ml-2 font-medium">{run.name}</span></div>
                <Badge tone={run.status === 'completed' ? 'success' : 'warning'}>{run.status}</Badge>
              </Card>
            ))}
          </div>
        )
      )}
    </div>
  );
}
