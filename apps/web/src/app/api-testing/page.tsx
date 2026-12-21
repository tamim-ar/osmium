'use client';

import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Badge, Button, Card, ErrorBanner, Input, PageHeader, Select, Textarea } from '@/components/ui';

export default function ApiTestingPage() {
  const [method, setMethod] = useState<'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'>('GET');
  const [url, setUrl] = useState('http://127.0.0.1:8000/health');
  const [body, setBody] = useState('');

  const history = useQuery({
    queryKey: ['api-testing', 'history'],
    queryFn: () => api.get<Array<{ id: string; method: string; url: string; statusCode: number; durationMs: number; executedAt: string }>>('/api-testing/history'),
  });

  const send = useMutation({
    mutationFn: () =>
      api.post<unknown>('/api-testing/send', {
        request: {
          name: `${method} ${url}`,
          method,
          url,
          headers: [],
          queryParams: [],
          body: body.trim() ? { type: 'json', raw: body } : { type: 'none' },
          auth: { type: 'none' },
          assertions: [],
        },
      }),
  });

  return (
    <div>
      <PageHeader
        title="API Testing"
        description="Send HTTP requests through the Python HTTPX engine with secret-safe history and assertions."
      />
      {send.isError && <ErrorBanner message={(send.error as Error).message} />}

      <Card className="mb-6 space-y-3">
        <div className="flex flex-wrap gap-2">
          <div className="w-28">
            <Select value={method} onChange={(e) => setMethod(e.target.value as typeof method)}>
              <option value="GET">GET</option>
              <option value="POST">POST</option>
              <option value="PUT">PUT</option>
              <option value="PATCH">PATCH</option>
              <option value="DELETE">DELETE</option>
            </Select>
          </div>
          <div className="min-w-64 flex-1">
            <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://api.example.com/health" />
          </div>
          <Button onClick={() => send.mutate()} disabled={send.isPending}>
            {send.isPending ? 'Sending...' : 'Send'}
          </Button>
        </div>
        {['POST', 'PUT', 'PATCH'].includes(method) && (
          <Textarea value={body} onChange={(e) => setBody(e.target.value)} rows={4} placeholder='{"key": "value"}' className="font-mono" />
        )}
        {send.data !== undefined && (
          <pre className="max-h-80 overflow-auto rounded border border-[var(--border)] bg-[var(--bg)] p-3 font-mono text-[11px]">
            {JSON.stringify(send.data, null, 2)}
          </pre>
        )}
      </Card>

      <h2 className="mb-3 text-sm font-medium">Recent Request History</h2>
      <div className="space-y-2">
        {(history.data ?? []).slice(0, 15).map((entry) => (
          <Card key={entry.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="truncate">
              <Badge tone="accent">{entry.method}</Badge>
              <span className="ml-2 font-mono">{entry.url}</span>
            </div>
            <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
              <Badge tone={entry.statusCode < 400 ? 'success' : 'danger'}>{entry.statusCode}</Badge>
              <span>{entry.durationMs}ms</span>
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}
