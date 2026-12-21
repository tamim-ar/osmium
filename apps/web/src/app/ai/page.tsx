'use client';

import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUp,
  Bot,
  Brain,
  Check,
  Copy,
  KeyRound,
  MessageSquare,
  PanelLeft,
  Plus,
  RefreshCw,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  User,
} from 'lucide-react';
import { API_BASE_URL, api } from '@/lib/api';
import { Badge, Button, Card, EmptyState, ErrorBanner, Input } from '@/components/ui';

const OSM_MODEL_ID = 'osm-1.0';

type ViewMode = 'chat' | 'memory' | 'models';

interface AiStatus {
  configured: boolean;
  source: 'secret-store' | 'environment' | 'none';
  defaultModel: string;
  models: string[];
  baseUrl: string;
  secretStoreBackend: string | null;
}

interface PublicApiKey {
  id: string;
  label: string;
  baseUrl: string;
  maskedKey: string;
  models: string[];
  modelCount: number;
  source: 'secret-store' | 'environment';
  createdAt: string;
  updatedAt: string;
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

const SUGGESTIONS = [
  'Give me a system overview',
  'Show open defects',
  'What are my repositories?',
  'Summarize recent activity',
];

function formatModelName(model?: string | null) {
  if (!model || model === OSM_MODEL_ID) return 'OSM 1.0';
  return model;
}

function formatTime(iso: string) {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export default function AiPage() {
  const qc = useQueryClient();
  const [view, setView] = useState<ViewMode>('chat');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [apiKey, setApiKey] = useState('');
  const [keyLabel, setKeyLabel] = useState('');
  const [keyBaseUrl, setKeyBaseUrl] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedConvId, setSelectedConvId] = useState<string | null>(null);
  const [prompt, setPrompt] = useState('');
  const [pendingUserMsg, setPendingUserMsg] = useState<string | null>(null);
  const [streamingText, setStreamingText] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [teachQuestion, setTeachQuestion] = useState('');
  const [teachAnswer, setTeachAnswer] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const status = useQuery({ queryKey: ['ai', 'status'], queryFn: () => api.get<AiStatus>('/ai/status') });
  const apiKeys = useQuery({ queryKey: ['ai', 'keys'], queryFn: () => api.get<PublicApiKey[]>('/ai/keys') });
  const memory = useQuery({ queryKey: ['ai', 'osm', 'memory'], queryFn: () => api.get<OsmMemoryEntry[]>('/ai/osm/memory') });
  const conversations = useQuery({ queryKey: ['ai', 'conversations'], queryFn: () => api.get<Conversation[]>('/ai/conversations') });

  const convList = conversations.data ?? [];
  const activeConv = convList.find((c) => c.id === selectedConvId) ?? convList[0] ?? null;
  const activeModel = status.data?.defaultModel || OSM_MODEL_ID;
  const keyList = apiKeys.data ?? [];
  const availableModels = status.data?.models ?? [OSM_MODEL_ID];
  const externalModelCount = availableModels.filter((m) => m !== OSM_MODEL_ID).length;
  const messages = activeConv?.messages ?? [];

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: isStreaming ? 'auto' : 'smooth' });
  }, [messages.length, pendingUserMsg, streamingText, isStreaming]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(t);
  }, [notice]);

  function resizeTextarea() {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }

  const addKey = useMutation({
    mutationFn: () =>
      api.post<{ key: PublicApiKey; status: AiStatus }>('/ai/keys', {
        label: keyLabel.trim() || undefined,
        apiKey: apiKey.trim(),
        baseUrl: keyBaseUrl.trim() || undefined,
      }),
    onSuccess: (res) => {
      setApiKey('');
      setKeyLabel('');
      setKeyBaseUrl('');
      setNotice(
        res.key.modelCount > 0
          ? `Added '${res.key.label}' and loaded ${res.key.modelCount} model(s).`
          : `Added '${res.key.label}', but no models were returned. Check the key or base URL.`,
      );
      void qc.invalidateQueries({ queryKey: ['ai', 'status'] });
      void qc.invalidateQueries({ queryKey: ['ai', 'keys'] });
      void qc.invalidateQueries({ queryKey: ['settings'] });
    },
  });

  const deleteKey = useMutation({
    mutationFn: (id: string) => api.delete<AiStatus>(`/ai/keys/${id}`),
    onSuccess: () => {
      setNotice('API key removed.');
      void qc.invalidateQueries({ queryKey: ['ai', 'status'] });
      void qc.invalidateQueries({ queryKey: ['ai', 'keys'] });
      void qc.invalidateQueries({ queryKey: ['settings'] });
    },
  });

  const refreshKey = useMutation({
    mutationFn: (id: string) => api.post<{ key: PublicApiKey; status: AiStatus }>(`/ai/keys/${id}/refresh`),
    onSuccess: (res) => {
      setNotice(`Refreshed '${res.key.label}': ${res.key.modelCount} model(s) available.`);
      void qc.invalidateQueries({ queryKey: ['ai', 'status'] });
      void qc.invalidateQueries({ queryKey: ['ai', 'keys'] });
      void qc.invalidateQueries({ queryKey: ['settings'] });
    },
  });

  const refreshModels = useMutation({
    mutationFn: () => api.post<AiStatus>('/ai/models/refresh'),
    onSuccess: (next) => {
      const count = next.models.filter((m) => m !== OSM_MODEL_ID).length;
      setNotice(`Refreshed all keys — ${count} external model(s) loaded.`);
      void qc.invalidateQueries({ queryKey: ['ai', 'status'] });
      void qc.invalidateQueries({ queryKey: ['ai', 'keys'] });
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
      setNotice('Saved to OSM 1.0 local memory.');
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
      setNotice(vars.rating === 'helpful' ? 'Feedback saved — reinforced this answer.' : 'Feedback saved — lowered its rank.');
      void qc.invalidateQueries({ queryKey: ['ai', 'osm', 'memory'] });
    },
  });

  const createConv = useMutation({
    mutationFn: () => api.post<Conversation>('/ai/conversations', { title: 'New conversation', model: activeModel }),
    onSuccess: (conv) => {
      setSelectedConvId(conv.id);
      setChatError(null);
      setView('chat');
      void qc.invalidateQueries({ queryKey: ['ai', 'conversations'] });
      textareaRef.current?.focus();
    },
  });

  const deleteConv = useMutation({
    mutationFn: (id: string) => api.delete(`/ai/conversations/${id}?confirm=true`),
    onSuccess: (_res, deletedId) => {
      if (selectedConvId === deletedId) setSelectedConvId(null);
      void qc.invalidateQueries({ queryKey: ['ai', 'conversations'] });
    },
  });

  async function sendMessage(rawMessage: string) {
    const message = rawMessage.trim();
    if (!message || isStreaming) return;
    setChatError(null);
    setPrompt('');
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
    setPendingUserMsg(message);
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
      setPendingUserMsg(null);
      setStreamingText('');
      setIsStreaming(false);
    }
  }

  function handleFormSubmit(e: React.FormEvent) {
    e.preventDefault();
    void sendMessage(prompt);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void sendMessage(prompt);
    }
  }

  async function handleCopy(id: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    } catch {
      // Clipboard may be unavailable in non-secure contexts
    }
  }

  const errorMessage =
    chatError ||
    (status.error as Error | null)?.message ||
    (addKey.error as Error | null)?.message ||
    (deleteKey.error as Error | null)?.message ||
    (refreshKey.error as Error | null)?.message ||
    (refreshModels.error as Error | null)?.message ||
    (selectModel.error as Error | null)?.message ||
    (teachOsm.error as Error | null)?.message ||
    null;

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden bg-[var(--bg)]">
      {/* Left Conversation Sidebar (shown only in Chat view) */}
      {view === 'chat' && sidebarOpen && (
        <aside className="flex w-64 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--surface)]">
          <div className="flex items-center justify-between gap-2 p-3">
            <button
              type="button"
              onClick={() => createConv.mutate()}
              disabled={createConv.isPending}
              className="flex flex-1 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] px-3 py-2 text-xs font-medium text-[var(--text)] transition-colors hover:border-[var(--accent)] disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>New chat</span>
            </button>
          </div>

          <div className="flex-1 space-y-0.5 overflow-y-auto px-2 pb-3">
            <div className="px-2 pb-1.5 pt-2 text-[10px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
              Conversations
            </div>
            {convList.length === 0 ? (
              <div className="px-2 py-6 text-center text-[11px] text-[var(--text-muted)]">
                No conversations yet
              </div>
            ) : (
              convList.map((conv) => {
                const isActive = activeConv?.id === conv.id;
                return (
                  <div
                    key={conv.id}
                    className={`group flex items-center gap-1 rounded-lg px-2 py-2 text-xs transition-colors ${
                      isActive
                        ? 'bg-[var(--surface-elevated)] text-[var(--text)]'
                        : 'text-[var(--text-muted)] hover:bg-[var(--surface-elevated)]/60 hover:text-[var(--text)]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedConvId(conv.id);
                        setChatError(null);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <MessageSquare className="h-3.5 w-3.5 shrink-0 opacity-70" />
                      <span className="truncate">{conv.title || 'New conversation'}</span>
                    </button>
                    <button
                      type="button"
                      title="Delete conversation"
                      onClick={() => deleteConv.mutate(conv.id)}
                      className="rounded p-1 opacity-0 transition-opacity hover:bg-[var(--danger)]/15 hover:text-[var(--danger)] group-hover:opacity-100"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </aside>
      )}

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Clean Top Bar */}
        <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--surface)]/60 px-4">
          <div className="flex min-w-0 items-center gap-2">
            {view === 'chat' && (
              <button
                type="button"
                onClick={() => setSidebarOpen((v) => !v)}
                className="rounded-md p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-elevated)] hover:text-[var(--text)]"
                title={sidebarOpen ? 'Hide chat history' : 'Show chat history'}
              >
                <PanelLeft className="h-4 w-4" />
              </button>
            )}

            <select
              aria-label="Select AI model"
              className="rounded-md border border-transparent bg-transparent px-2 py-1 text-xs font-semibold text-[var(--text)] outline-none transition-colors hover:bg-[var(--surface-elevated)] focus:border-[var(--border)]"
              value={activeModel}
              disabled={selectModel.isPending}
              onChange={(e) => selectModel.mutate(e.target.value)}
            >
              {availableModels.map((model) => (
                <option key={model} value={model} className="bg-[var(--surface)] text-[var(--text)]">
                  {model === OSM_MODEL_ID ? 'OSM 1.0 (Local)' : model}
                </option>
              ))}
            </select>
          </div>

          {/* Segmented View Switcher: Chat separated from Memory & Models */}
          <div className="inline-flex items-center rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] p-0.5 text-[11px] font-medium">
            <TabButton active={view === 'chat'} onClick={() => setView('chat')} icon={MessageSquare} label="Chat" />
            <TabButton
              active={view === 'memory'}
              onClick={() => setView('memory')}
              icon={Brain}
              label={`Memory${memory.data?.length ? ` (${memory.data.length})` : ''}`}
            />
            <TabButton active={view === 'models'} onClick={() => setView('models')} icon={KeyRound} label="Models & Keys" />
          </div>
        </div>

        {/* Toast-like inline feedback */}
        {(notice || errorMessage) && (
          <div className="mx-auto w-full max-w-3xl px-4 pt-3">
            {errorMessage && <ErrorBanner message={errorMessage} />}
            {notice && (
              <div className="rounded-lg border border-[var(--success)]/35 bg-[var(--success)]/10 px-3 py-2 text-xs text-[var(--success)]">
                {notice}
              </div>
            )}
          </div>
        )}

        {/* ==================== CHAT-ONLY VIEW ==================== */}
        {view === 'chat' && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex-1 overflow-y-auto px-4">
              {messages.length === 0 && !pendingUserMsg && !isStreaming ? (
                <div className="mx-auto flex h-full max-w-2xl flex-col items-center justify-center py-12 text-center">
                  <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--accent)]">
                    <Sparkles className="h-6 w-6" />
                  </div>
                  <h1 className="text-xl font-semibold tracking-tight">How can I help you today?</h1>
                  <p className="mt-1.5 text-xs text-[var(--text-muted)]">
                    {activeModel === OSM_MODEL_ID
                      ? 'Chatting locally with OSM 1.0 — private, fast, and connected to your workspace.'
                      : `Chatting with ${activeModel}.`}
                  </p>
                  <div className="mt-7 grid w-full max-w-lg grid-cols-1 gap-2 sm:grid-cols-2">
                    {SUGGESTIONS.map((item) => (
                      <button
                        key={item}
                        type="button"
                        onClick={() => void sendMessage(item)}
                        className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-left text-xs text-[var(--text)] transition-colors hover:border-[var(--accent)]/60 hover:bg-[var(--surface-elevated)]"
                      >
                        {item}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="mx-auto max-w-3xl space-y-6 py-6">
                  {messages.map((msg, idx) => {
                    const prevUserMsg =
                      msg.role === 'assistant' ? messages.slice(0, idx).reverse().find((m) => m.role === 'user') : undefined;
                    const isUser = msg.role === 'user';
                    return (
                      <div key={msg.id} className={`flex gap-3 ${isUser ? 'justify-end' : 'justify-start'}`}>
                        {!isUser && (
                          <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--accent)]">
                            <Bot className="h-3.5 w-3.5" />
                          </div>
                        )}
                        <div className={`min-w-0 ${isUser ? 'max-w-[78%]' : 'flex-1'}`}>
                          {isUser ? (
                            <div className="rounded-2xl rounded-tr-sm bg-[var(--surface-elevated)] px-4 py-2.5 text-sm leading-relaxed text-[var(--text)] whitespace-pre-wrap">
                              {msg.content}
                            </div>
                          ) : (
                            <div className="group space-y-1.5">
                              <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
                                <span className="font-medium text-[var(--text)]">{formatModelName(msg.model)}</span>
                                <span>{formatTime(msg.createdAt)}</span>
                              </div>
                              <div className="text-sm leading-relaxed text-[var(--text)] whitespace-pre-wrap">
                                {msg.content}
                              </div>
                              <div className="flex items-center gap-1 pt-0.5 opacity-80">
                                <button
                                  type="button"
                                  onClick={() => void handleCopy(msg.id, msg.content)}
                                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-elevated)] hover:text-[var(--text)]"
                                  title="Copy response"
                                >
                                  {copiedId === msg.id ? <Check className="h-3 w-3 text-[var(--success)]" /> : <Copy className="h-3 w-3" />}
                                  <span>{copiedId === msg.id ? 'Copied' : 'Copy'}</span>
                                </button>
                                {msg.model === OSM_MODEL_ID && prevUserMsg && (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        sendFeedback.mutate({ rating: 'helpful', question: prevUserMsg.content, answer: msg.content })
                                      }
                                      className="rounded-md p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-elevated)] hover:text-[var(--success)]"
                                      title="Helpful"
                                    >
                                      <ThumbsUp className="h-3.5 w-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        sendFeedback.mutate({ rating: 'unhelpful', question: prevUserMsg.content, answer: msg.content })
                                      }
                                      className="rounded-md p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-elevated)] hover:text-[var(--danger)]"
                                      title="Not helpful"
                                    >
                                      <ThumbsDown className="h-3.5 w-3.5" />
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                        {isUser && (
                          <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--accent)]/15 text-[var(--accent)]">
                            <User className="h-3.5 w-3.5" />
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {pendingUserMsg && (
                    <div className="flex justify-end gap-3">
                      <div className="max-w-[78%] rounded-2xl rounded-tr-sm bg-[var(--surface-elevated)] px-4 py-2.5 text-sm leading-relaxed text-[var(--text)] whitespace-pre-wrap">
                        {pendingUserMsg}
                      </div>
                      <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--accent)]/15 text-[var(--accent)]">
                        <User className="h-3.5 w-3.5" />
                      </div>
                    </div>
                  )}

                  {isStreaming && (
                    <div className="flex justify-start gap-3">
                      <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--accent)]">
                        <Bot className="h-3.5 w-3.5" />
                      </div>
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
                          <span className="font-medium text-[var(--text)]">{formatModelName(activeModel)}</span>
                          <span className="inline-flex items-center gap-1">
                            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--accent)]" />
                            thinking…
                          </span>
                        </div>
                        {streamingText && (
                          <div className="text-sm leading-relaxed text-[var(--text)] whitespace-pre-wrap">
                            {streamingText}
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  <div ref={messagesEndRef} />
                </div>
              )}
            </div>

            {/* Bottom Composer */}
            <div className="shrink-0 px-4 pb-4 pt-2">
              <form
                onSubmit={handleFormSubmit}
                className="mx-auto flex max-w-3xl items-end gap-2 rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2 shadow-sm transition-colors focus-within:border-[var(--accent)]/70"
              >
                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={prompt}
                  onChange={(e) => {
                    setPrompt(e.target.value);
                    resizeTextarea();
                  }}
                  onKeyDown={handleKeyDown}
                  placeholder={`Message ${formatModelName(activeModel)}…`}
                  className="max-h-[180px] flex-1 resize-none bg-transparent py-1.5 pl-1 text-sm text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={!prompt.trim() || isStreaming}
                  aria-label="Send message"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--accent)] text-white transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
              </form>
              <div className="mx-auto mt-1.5 max-w-3xl text-center text-[10px] text-[var(--text-muted)]">
                {activeModel === OSM_MODEL_ID ? 'OSM 1.0 runs locally · ' : ''}
                Enter to send · Shift+Enter for new line
              </div>
            </div>
          </div>
        )}

        {/* ==================== MEMORY VIEW (SEPARATED) ==================== */}
        {view === 'memory' && (
          <div className="flex-1 overflow-y-auto p-6">
            <div className="mx-auto max-w-3xl space-y-6">
              <div>
                <h1 className="text-lg font-semibold tracking-tight">OSM 1.0 Local Memory</h1>
                <p className="mt-1 text-xs text-[var(--text-muted)]">
                  Teach system facts, runbooks, or fixes. OSM 1.0 stores them locally in JSON and ranks them higher when marked helpful.
                </p>
              </div>

              <Card className="space-y-3">
                <div className="text-xs font-medium">Add New Memory</div>
                <form
                  className="space-y-2.5"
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
                    className="min-h-24 w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-xs text-[var(--text)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent)]"
                    value={teachAnswer}
                    onChange={(e) => setTeachAnswer(e.target.value)}
                    placeholder="Answer or steps OSM 1.0 should remember..."
                  />
                  <Button type="submit" disabled={!teachQuestion.trim() || !teachAnswer.trim() || teachOsm.isPending}>
                    {teachOsm.isPending ? 'Saving...' : 'Save to Memory'}
                  </Button>
                </form>
              </Card>

              <div className="space-y-3">
                <div className="text-xs font-medium text-[var(--text-muted)]">
                  Learned Memory ({memory.data?.length ?? 0})
                </div>
                {(memory.data ?? []).length === 0 ? (
                  <EmptyState
                    title="No learned memories yet"
                    description="Teach OSM 1.0 above or click thumbs-up on a chat answer to build local memory."
                  />
                ) : (
                  (memory.data ?? []).map((entry) => (
                    <Card key={entry.id} className="flex flex-wrap items-start justify-between gap-3 text-xs">
                      <div className="min-w-64 flex-1">
                        <div className="font-medium text-[var(--text)]">{entry.question}</div>
                        <div className="mt-1 whitespace-pre-wrap text-[var(--text-muted)]">{entry.answer}</div>
                        <div className="mt-2 flex flex-wrap gap-3 text-[10px] text-[var(--text-muted)]">
                          <span>Source: {entry.source}</span>
                          <span>Used: {entry.useCount}</span>
                          <span>Helpful: {entry.helpfulCount}</span>
                          <span>Not helpful: {entry.unhelpfulCount}</span>
                        </div>
                      </div>
                      <Button variant="danger" disabled={deleteMemory.isPending} onClick={() => deleteMemory.mutate(entry.id)}>
                        <Trash2 className="h-3.5 w-3.5" />
                        <span>Delete</span>
                      </Button>
                    </Card>
                  ))
                )}
              </div>
            </div>
          </div>
        )}

        {/* ==================== MODELS & KEYS VIEW (SEPARATED) ==================== */}
        {view === 'models' && (
          <div className="flex-1 overflow-y-auto p-6">
            <div className="mx-auto max-w-3xl space-y-6">
              <div>
                <h1 className="text-lg font-semibold tracking-tight">Models &amp; API Keys</h1>
                <p className="mt-1 text-xs text-[var(--text-muted)]">
                  Only <span className="font-medium text-[var(--text)]">OSM 1.0 (Local)</span> is shown by default. Add one or more API keys to load their real models automatically.
                </p>
              </div>

              {/* Add API Key */}
              <Card className="space-y-3 text-xs">
                <div>
                  <div className="text-sm font-medium">Add API Key</div>
                  <p className="mt-0.5 text-[var(--text-muted)]">
                    Keys are stored encrypted in your OS credential store. Base URL is auto-detected for Groq (<code className="text-[11px]">gsk_</code>), OpenRouter (<code className="text-[11px]">sk-or-</code>), and OpenAI (<code className="text-[11px]">sk-</code>).
                  </p>
                </div>
                <form
                  className="space-y-2.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (apiKey.trim()) addKey.mutate();
                  }}
                >
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <Input
                      value={keyLabel}
                      onChange={(e) => setKeyLabel(e.target.value)}
                      placeholder="Label (optional, e.g. Groq, OpenAI)"
                    />
                    <Input
                      value={keyBaseUrl}
                      onChange={(e) => setKeyBaseUrl(e.target.value)}
                      placeholder="Base URL (optional, auto-detected)"
                    />
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <div className="min-w-64 flex-1">
                      <Input
                        type="password"
                        value={apiKey}
                        onChange={(e) => setApiKey(e.target.value)}
                        placeholder="Paste API key to fetch available models..."
                        autoComplete="off"
                      />
                    </div>
                    <Button type="submit" disabled={!apiKey.trim() || addKey.isPending}>
                      <Plus className="h-3.5 w-3.5" />
                      <span>{addKey.isPending ? 'Loading models...' : 'Add Key & Load Models'}</span>
                    </Button>
                  </div>
                </form>
              </Card>

              {/* Saved API Keys */}
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-medium text-[var(--text-muted)]">
                    API Keys ({keyList.length}) · External Models ({externalModelCount})
                  </div>
                  {keyList.length > 0 && (
                    <Button type="button" variant="secondary" disabled={refreshModels.isPending} onClick={() => refreshModels.mutate()}>
                      <RefreshCw className={`h-3.5 w-3.5 ${refreshModels.isPending ? 'animate-spin' : ''}`} />
                      <span>{refreshModels.isPending ? 'Refreshing...' : 'Refresh All'}</span>
                    </Button>
                  )}
                </div>

                {keyList.length === 0 ? (
                  <EmptyState
                    title="No API keys added yet"
                    description="Add an API key above to load its models. Until then, only local OSM 1.0 is listed."
                  />
                ) : (
                  keyList.map((entry) => (
                    <Card key={entry.id} className="space-y-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-medium">{entry.label}</span>
                            <Badge tone={entry.modelCount > 0 ? 'success' : 'warning'}>
                              {entry.modelCount} model{entry.modelCount === 1 ? '' : 's'}
                            </Badge>
                          </div>
                          <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                            {entry.maskedKey} · {entry.baseUrl}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Button
                            type="button"
                            variant="secondary"
                            disabled={refreshKey.isPending}
                            onClick={() => refreshKey.mutate(entry.id)}
                          >
                            <RefreshCw className="h-3.5 w-3.5" />
                            <span>Refresh</span>
                          </Button>
                          <Button
                            type="button"
                            variant="danger"
                            disabled={deleteKey.isPending}
                            onClick={() => deleteKey.mutate(entry.id)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            <span>Remove</span>
                          </Button>
                        </div>
                      </div>

                      {entry.models.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5 border-t border-[var(--border)] pt-2.5">
                          {entry.models.map((model) => {
                            const selected = activeModel === model;
                            return (
                              <button
                                key={model}
                                type="button"
                                onClick={() => selectModel.mutate(model)}
                                className={`rounded-md border px-2 py-1 text-[11px] transition-colors ${
                                  selected
                                    ? 'border-[var(--accent)] bg-[var(--accent)]/15 font-medium text-[var(--accent)]'
                                    : 'border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-muted)] hover:border-[var(--accent)]/60 hover:text-[var(--text)]'
                                }`}
                                title="Click to use this model in chat"
                              >
                                {model}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="border-t border-[var(--border)] pt-2.5 text-[11px] text-[var(--text-muted)]">
                          No models returned from <code>{entry.baseUrl}/models</code>. Verify the key or base URL, then click Refresh.
                        </div>
                      )}
                    </Card>
                  ))
                )}
              </div>

              {/* Active Model Card */}
              <Card className="flex flex-wrap items-center justify-between gap-3 text-xs">
                <div>
                  <div className="text-[11px] text-[var(--text-muted)]">Active Chat Model</div>
                  <div className="mt-0.5 text-sm font-medium">
                    {activeModel === OSM_MODEL_ID ? 'OSM 1.0 (Local)' : activeModel}
                  </div>
                </div>
                <select
                  aria-label="Active chat model"
                  className="min-w-56 rounded-md border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-xs text-[var(--text)] outline-none focus:border-[var(--accent)]"
                  value={activeModel}
                  disabled={selectModel.isPending}
                  onChange={(e) => selectModel.mutate(e.target.value)}
                >
                  {availableModels.map((model) => (
                    <option key={model} value={model}>
                      {model === OSM_MODEL_ID ? 'OSM 1.0 (Local • Self-improving)' : model}
                    </option>
                  ))}
                </select>
              </Card>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function TabButton({
  active,
  onClick,
  icon: Icon,
  label,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ComponentType<{ className?: string }>;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 transition-colors ${
        active
          ? 'bg-[var(--surface)] text-[var(--text)] shadow-sm'
          : 'text-[var(--text-muted)] hover:text-[var(--text)]'
      }`}
    >
      <Icon className="h-3.5 w-3.5" />
      <span>{label}</span>
    </button>
  );
}
