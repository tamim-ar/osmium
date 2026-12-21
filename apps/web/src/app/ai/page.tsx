'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { API_BASE_URL, api } from '@/lib/api';
import { Badge, Button, Card, EmptyState, ErrorBanner, Input, PageHeader } from '@/components/ui';

const OSM_MODEL_ID = 'osm-1.0';

interface AiStatus {
  configured: boolean;
  source: 'secret-store' | 'environment' | 'none';
  defaultModel: string;
  models: string[];
  baseUrl: string;
  secretStoreBackend: string | null;
}

interface OsmMemoryEntry {
  id: string;
  question: string;
  answer: string;
  source: 'taught' | 'feedback' | 'system';
  helpfulCount: number;
  unhelpfulCount: number;
  useCount: number;
  updatedAt: string;
}

interface AiMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  model?: string | null;
  error?: string | null;
  createdAt: string;
}

interface Conversation {
  id: string;
  title: string;
  model?: string;
  messages?: AiMessage[];
  updatedAt: string;
}

export default function AiPage() {
  const qc = useQueryClient();
  const [apiKey, setApiKey] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedConvId, setSelectedConvId] = useState<string | null>(null);
  const [prompt, setPrompt] = useState('');
  const [streamingText, setStreamingText] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [teachQuestion, setTeachQuestion] = useState('');
  const [teachAnswer, setTeachAnswer] = useState('');

  const status = useQuery({ queryKey: ['ai', 'status'], queryFn: () => api.get<AiStatus>('/ai/status') });
  const memory = useQuery({ queryKey: ['ai', 'osm', 'memory'], queryFn: () => api.get<OsmMemoryEntry[]>('/ai/osm/memory') });
  const conversations = useQuery({ queryKey: ['ai', 'conversations'], queryFn: () => api.get<Conversation[]>('/ai/conversations') });

  const activeConv = conversations.data?.find((c) => c.id === selectedConvId) ?? conversations.data?.[0] ?? null;
  const activeModel = status.data?.defaultModel || OSM_MODEL_ID;
  const hasExternalKey = (status.data?.source ?? 'none') !== 'none';

  const saveKey = useMutation({
    mutationFn: () => api.put<AiStatus>('/ai/key', { apiKey: apiKey.trim() }),
    onSuccess: (next) => {
      setApiKey('');
      setNotice(`API key saved securely. ${next.models.length} model(s) ready.`);
      void qc.invalidateQueries({ queryKey: ['ai', 'status'] });
      void qc.invalidateQueries({ queryKey: ['settings'] });
    },
  });

  const removeKey = useMutation({
    mutationFn: () => api.delete<AiStatus>('/ai/key'),
    onSuccess: () => {
      setNotice('Stored API key removed. Using local OSM 1.0.');
      void qc.invalidateQueries({ queryKey: ['ai', 'status'] });
    },
  });

  const refreshModels = useMutation({
    mutationFn: () => api.post<AiStatus>('/ai/models/refresh'),
    onSuccess: (next) => {
      setNotice(`Refreshed ${next.models.length} model(s).`);
      void qc.invalidateQueries({ queryKey: ['ai', 'status'] });
      void qc.invalidateQueries({ queryKey: ['settings'] });
    },
  });

  const selectModel = useMutation({
    mutationFn: (model: string) => api.patch('/settings', { ai: { defaultModel: model } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['ai', 'status'] });
      void qc.invalidateQueries({ queryKey: ['settings'] });
    },
  });

  const teachOsm = useMutation({
    mutationFn: () => api.post<OsmMemoryEntry>('/ai/osm/memory', { question: teachQuestion.trim(), answer: teachAnswer.trim() }),
    onSuccess: () => {
      setTeachQuestion('');
      setTeachAnswer('');
      setNotice('OSM 1.0 learned this locally and saved it to your JSON database.');
      void qc.invalidateQueries({ queryKey: ['ai', 'osm', 'memory'] });
    },
  });

  const deleteMemory = useMutation({
    mutationFn: (id: string) => api.delete(`/ai/osm/memory/${id}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['ai', 'osm', 'memory'] }),
  });

  const sendFeedback = useMutation({
    mutationFn: (payload: { rating: 'helpful' | 'unhelpful'; question?: string; answer?: string }) =>
      api.post('/ai/osm/feedback', payload),
    onSuccess: (_res, vars) => {
      setNotice(vars.rating === 'helpful' ? 'Feedback saved — OSM 1.0 reinforced this answer.' : 'Feedback saved — OSM 1.0 lowered its rank.');
      void qc.invalidateQueries({ queryKey: ['ai', 'osm', 'memory'] });
    },
  });

  const createConv = useMutation({
    mutationFn: () => api.post<Conversation>('/ai/conversations', { title: 'New conversation', model: activeModel }),
    onSuccess: (conv) => {
      setSelectedConvId(conv.id);
      void qc.invalidateQueries({ queryKey: ['ai', 'conversations'] });
    },
  });

  async function handleSendMessage(e: React.FormEvent) {
    e.preventDefault();
    const message = prompt.trim();
    if (!message || isStreaming) return;
    setChatError(null);
    setPrompt('');
    setStreamingText('');
    setIsStreaming(true);

    try {
      const response = await fetch(`${API_BASE_URL}/ai/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: activeConv?.id,
          message,
          task: 'chat',
          model: activeModel,
        }),
      });
      if (!response.ok || !response.body) {
        throw new Error(`Chat request failed (HTTP ${response.status}).`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const payload = JSON.parse(line.slice(5).trim()) as {
            type: string;
            content?: string;
            conversationId?: string;
            message?: string;
          };
          if (payload.type === 'meta' && payload.conversationId) {
            setSelectedConvId(payload.conversationId);
          } else if (payload.type === 'delta' && payload.content) {
            setStreamingText((prev) => prev + payload.content);
          } else if (payload.type === 'error' && payload.message) {
            setChatError(payload.message);
          }
        }
      }
      await qc.invalidateQueries({ queryKey: ['ai', 'conversations'] });
    } catch (err) {
      setChatError((err as Error).message);
    } finally {
      setStreamingText('');
      setIsStreaming(false);
    }
  }

  const errorMessage =
    chatError ||
    (status.error as Error | null)?.message ||
    (saveKey.error as Error | null)?.message ||
    (removeKey.error as Error | null)?.message ||
    (refreshModels.error as Error | null)?.message ||
    (selectModel.error as Error | null)?.message ||
    (teachOsm.error as Error | null)?.message ||
    null;

  const messages = activeConv?.messages ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        title="AI Assistant — OSM 1.0"
        description="Built-in local model that knows your system and improves automatically as you use it. Optional API key unlocks extra models."
      />
      {errorMessage && <ErrorBanner message={errorMessage} />}
      {notice && (
        <div className="rounded-md border border-[var(--success)]/40 bg-[var(--success)]/10 px-3 py-2 text-xs text-[var(--success)]">
          {notice}
        </div>
      )}

      {/* Model & Status */}
      <Card className="space-y-4 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="font-medium">Active Model: {activeModel === OSM_MODEL_ID ? 'OSM 1.0 (Local)' : activeModel}</div>
            <div className="mt-0.5 text-[var(--text-muted)]">
              {activeModel === OSM_MODEL_ID
                ? `100% local & offline • ${memory.data?.length ?? 0} learned memory item(s) • Auto-improves with feedback`
                : `${status.data?.models.length ?? 0} model(s) loaded`}
            </div>
          </div>
          <Badge tone={activeModel === OSM_MODEL_ID || hasExternalKey ? 'success' : 'warning'}>
            {activeModel === OSM_MODEL_ID ? 'Local Ready' : hasExternalKey ? 'API Configured' : 'Key Required'}
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="ai-model-select" className="text-[11px] text-[var(--text-muted)]">
            Model
          </label>
          <select
            id="ai-model-select"
            className="min-w-64 flex-1 rounded-md border border-[var(--border)] bg-[var(--surface-2)] px-3 py-1.5 text-xs text-[var(--text)] outline-none focus:border-[var(--accent)]"
            value={activeModel}
            disabled={selectModel.isPending}
            onChange={(e) => selectModel.mutate(e.target.value)}
          >
            {(status.data?.models ?? [OSM_MODEL_ID]).map((model) => (
              <option key={model} value={model}>
                {model === OSM_MODEL_ID ? 'OSM 1.0 (Local • Self-improving)' : model}
              </option>
            ))}
          </select>
          {hasExternalKey && (
            <Button type="button" variant="secondary" disabled={refreshModels.isPending} onClick={() => refreshModels.mutate()}>
              {refreshModels.isPending ? 'Refreshing...' : 'Refresh Models'}
            </Button>
          )}
        </div>

        <form
          className="flex flex-wrap gap-2 border-t border-[var(--border)] pt-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (apiKey.trim()) saveKey.mutate();
          }}
        >
          <div className="min-w-64 flex-1">
            <Input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={hasExternalKey ? 'Optional: replace stored external API key' : 'Optional: add external API key to load more models'}
              autoComplete="off"
            />
          </div>
          <Button type="submit" variant="secondary" disabled={!apiKey.trim() || saveKey.isPending}>
            {saveKey.isPending ? 'Loading models...' : 'Save API Key'}
          </Button>
          {hasExternalKey && (
            <Button type="button" variant="secondary" disabled={removeKey.isPending} onClick={() => removeKey.mutate()}>
              Remove Key
            </Button>
          )}
        </form>
      </Card>

      {/* Chat */}
      <Card className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm font-medium">{activeConv ? activeConv.title : 'Chat with OSM 1.0'}</div>
          <Button variant="secondary" disabled={createConv.isPending} onClick={() => createConv.mutate()}>
            New Chat
          </Button>
        </div>

        <div className="max-h-96 space-y-3 overflow-y-auto rounded-md border border-[var(--border)] bg-[var(--surface-2)]/40 p-3 text-xs">
          {messages.length === 0 && !isStreaming ? (
            <div className="text-[var(--text-muted)]">
              Try asking: <em>&quot;Give me a system overview&quot;</em>, <em>&quot;Show open defects&quot;</em>, <em>&quot;What are my repositories?&quot;</em>, or teach OSM 1.0 below.
            </div>
          ) : (
            messages.map((msg, idx) => {
              const prevUserMsg = msg.role === 'assistant' ? messages.slice(0, idx).reverse().find((m) => m.role === 'user') : undefined;
              return (
                <div
                  key={msg.id}
                  className={`rounded-md p-2.5 ${
                    msg.role === 'user' ? 'ml-8 bg-[var(--accent)]/15' : 'mr-8 border border-[var(--border)] bg-[var(--surface)]'
                  }`}
                >
                  <div className="mb-1 flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                    <span>{msg.role === 'user' ? 'You' : msg.model === OSM_MODEL_ID ? 'OSM 1.0 (Local)' : msg.model || 'Assistant'}</span>
                    <span>{new Date(msg.createdAt).toLocaleTimeString()}</span>
                  </div>
                  <div className="whitespace-pre-wrap">{msg.content}</div>
                  {msg.role === 'assistant' && msg.model === OSM_MODEL_ID && prevUserMsg && (
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        className="rounded border border-[var(--border)] px-2 py-0.5 text-[10px] hover:bg-[var(--surface-2)]"
                        onClick={() => sendFeedback.mutate({ rating: 'helpful', question: prevUserMsg.content, answer: msg.content })}
                      >
                        Helpful
                      </button>
                      <button
                        type="button"
                        className="rounded border border-[var(--border)] px-2 py-0.5 text-[10px] hover:bg-[var(--surface-2)]"
                        onClick={() => sendFeedback.mutate({ rating: 'unhelpful', question: prevUserMsg.content, answer: msg.content })}
                      >
                        Not helpful
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
          {isStreaming && (
            <div className="mr-8 rounded-md border border-[var(--border)] bg-[var(--surface)] p-2.5">
              <div className="mb-1 text-[10px] text-[var(--text-muted)]">
                {activeModel === OSM_MODEL_ID ? 'OSM 1.0 (Local)' : activeModel} • thinking...
              </div>
              <div className="whitespace-pre-wrap">{streamingText || '...'}</div>
            </div>
          )}
        </div>

        <form className="flex flex-wrap gap-2" onSubmit={handleSendMessage}>
          <div className="min-w-64 flex-1">
            <Input
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={`Ask ${activeModel === OSM_MODEL_ID ? 'OSM 1.0 about your system' : activeModel}...`}
            />
          </div>
          <Button type="submit" disabled={!prompt.trim() || isStreaming}>
            {isStreaming ? 'Sending...' : 'Send'}
          </Button>
        </form>
      </Card>

      {/* Teach OSM 1.0 */}
      <Card className="space-y-3 text-xs">
        <div>
          <h2 className="text-sm font-medium">Teach OSM 1.0 (Auto-saved in JSON)</h2>
          <p className="text-[var(--text-muted)]">
            Add system facts, runbooks, or fixes. OSM 1.0 remembers them locally and ranks them higher when marked helpful.
          </p>
        </div>
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (teachQuestion.trim() && teachAnswer.trim()) teachOsm.mutate();
          }}
        >
          <Input
            value={teachQuestion}
            onChange={(e) => setTeachQuestion(e.target.value)}
            placeholder="Question or topic (e.g. How do we deploy staging?)"
          />
          <textarea
            className="min-h-20 w-full rounded-md border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-xs text-[var(--text)] outline-none focus:border-[var(--accent)]"
            value={teachAnswer}
            onChange={(e) => setTeachAnswer(e.target.value)}
            placeholder="Answer or steps OSM 1.0 should remember..."
          />
          <Button type="submit" disabled={!teachQuestion.trim() || !teachAnswer.trim() || teachOsm.isPending}>
            {teachOsm.isPending ? 'Saving...' : 'Save to OSM 1.0 Memory'}
          </Button>
        </form>

        <div className="space-y-2 border-t border-[var(--border)] pt-3">
          <div className="font-medium">Learned Memory ({memory.data?.length ?? 0})</div>
          {(memory.data ?? []).length === 0 ? (
            <EmptyState title="No learned memories yet" description="Teach OSM 1.0 above or mark an answer Helpful to build local memory." />
          ) : (
            (memory.data ?? []).map((entry) => (
              <div key={entry.id} className="flex flex-wrap items-start justify-between gap-2 rounded-md border border-[var(--border)] p-2.5">
                <div className="min-w-64 flex-1">
                  <div className="font-medium">{entry.question}</div>
                  <div className="mt-0.5 whitespace-pre-wrap text-[var(--text-muted)]">{entry.answer}</div>
                  <div className="mt-1 flex flex-wrap gap-2 text-[10px] text-[var(--text-muted)]">
                    <span>Source: {entry.source}</span>
                    <span>Used: {entry.useCount}</span>
                    <span>Helpful: {entry.helpfulCount}</span>
                    <span>Not helpful: {entry.unhelpfulCount}</span>
                  </div>
                </div>
                <Button variant="secondary" disabled={deleteMemory.isPending} onClick={() => deleteMemory.mutate(entry.id)}>
                  Delete
                </Button>
              </div>
            ))
          )}
        </div>
      </Card>
    </div>
  );
}
