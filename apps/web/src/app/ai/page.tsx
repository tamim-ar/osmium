'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Badge, Button, Card, EmptyState, ErrorBanner, Input, PageHeader } from '@/components/ui';

interface AiStatus {
  configured: boolean;
  provider: string;
  model: string;
  redactionEnabled: boolean;
  message?: string | null;
}

interface Conversation {
  id: string;
  title: string;
  model?: string;
  updatedAt: string;
}

export default function AiPage() {
  const qc = useQueryClient();
  const [title, setTitle] = useState('');

  const status = useQuery({ queryKey: ['ai', 'status'], queryFn: () => api.get<AiStatus>('/ai/status') });
  const conversations = useQuery({ queryKey: ['ai', 'conversations'], queryFn: () => api.get<Conversation[]>('/ai/conversations') });

  const createConv = useMutation({
    mutationFn: () => api.post('/ai/conversations', { title: title.trim() || 'New conversation' }),
    onSuccess: () => {
      setTitle('');
      void qc.invalidateQueries({ queryKey: ['ai', 'conversations'] });
    },
  });

  return (
    <div>
      <PageHeader
        title="AI Assistant (Groq)"
        description="Backend-only Groq API gateway with explicit context selection, secret redaction, and local history."
      />
      {status.isError && <ErrorBanner message={(status.error as Error).message} />}

      <Card className="mb-6 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div>
          <div className="font-medium">Provider: Groq</div>
          <div className="mt-0.5 text-[var(--text-muted)]">
            {status.data?.configured
              ? `Model: ${status.data.model} • Secret redaction: ${status.data.redactionEnabled ? 'ON' : 'OFF'}`
              : status.data?.message || 'Configure your Groq API key in Settings (stored securely in OS secret store).'}
          </div>
        </div>
        <Badge tone={status.data?.configured ? 'success' : 'warning'}>
          {status.data?.configured ? 'Configured' : 'Key Required'}
        </Badge>
      </Card>

      <Card className="mb-6">
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            createConv.mutate();
          }}
        >
          <div className="min-w-64 flex-1">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Conversation title (e.g. Analyze login test failures)" />
          </div>
          <Button type="submit" disabled={createConv.isPending}>Start Conversation</Button>
        </form>
      </Card>

      {conversations.isSuccess && conversations.data.length === 0 ? (
        <EmptyState title="No conversations yet" description="Start a conversation above. Repository context is only sent when explicitly selected." />
      ) : (
        <div className="space-y-2">
          {(conversations.data ?? []).map((conv) => (
            <Card key={conv.id} className="flex items-center justify-between text-xs">
              <div className="font-medium">{conv.title}</div>
              <div className="text-[11px] text-[var(--text-muted)]">{new Date(conv.updatedAt).toLocaleString()}</div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
