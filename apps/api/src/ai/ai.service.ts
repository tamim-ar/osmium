import { Inject, Injectable } from '@nestjs/common';
import {
  AI_TASK_LABELS,
  AiChatInputSchema,
  ConversationCreateInputSchema,
  ConversationUpdateInputSchema,
  EMBEDDED_MODEL_FALLBACKS,
  OSM_MODEL_ID,
  type AiChatInput,
  type AiContextInfo,
  type AiMessage,
  type AiStatus,
  type AiStreamEvent,
  type AiTask,
  type Conversation,
  type ConversationContext,
  type ConversationCreateInput,
  type ConversationUpdateInput,
  type Repository,
  type Settings,
} from '@nexora/types';
import { AppError, ErrorCodes, errorMessage, newId, nowIso, truncate } from '@nexora/shared';
import { DatabaseService } from '../database/database.module';
import { SettingsService } from '../settings/settings.service';
import { SecretStoreService } from '../secrets/secret-store.service';
import { ActivityService } from '../activity/activity.module';
import { RUNTIME_CONFIG, type RuntimeConfig } from '../runtime/runtime.config';
import { normalizeError, parseOrThrow, requireConfirm } from '../common/zod';
import { byNewest, compactTitle } from '../common/helpers';
import { AiContextService, ContextSelectionSchema, formatContextBlock, normalizeContextPath, type ContextSelection } from './ai-context.service';
import { AI_PROVIDER, type AiChatMessage, type AiProvider, type AiStreamResult, type AiUsage } from './ai-provider';
import { buildSystemPrompt } from './ai-prompts';
import { OsmLocalModelService } from './osm-local-model.service';

export const GROQ_KEY_SECRET = 'groq.apiKey';
export const DEFAULT_GROQ_BASE_URL = 'https://api.groq.com/openai/v1';

const MAX_STORED_MESSAGES = 500;
const MAX_HISTORY_MESSAGES = 24;
const MAX_HISTORY_CHARS = 12_000;

function defaultContext(): ConversationContext {
  return { projectId: null, repositoryId: null, files: [] };
}

function isAbortLike(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}

@Injectable()
export class AiService {
  constructor(
    private readonly database: DatabaseService,
    private readonly settings: SettingsService,
    private readonly secrets: SecretStoreService,
    private readonly activity: ActivityService,
    private readonly context: AiContextService,
    private readonly osm: OsmLocalModelService,
    @Inject(AI_PROVIDER) private readonly provider: AiProvider,
    @Inject(RUNTIME_CONFIG) private readonly runtime: RuntimeConfig,
  ) {}

  /* ------------------------------- configuration ------------------------------ */

  baseUrl(): string {
    return (this.runtime.env.OSMIUM_GROQ_API_URL || DEFAULT_GROQ_BASE_URL).replace(/\/+$/, '');
  }

  /** Resolve the Groq API key: OS credential store first, then GROQ_API_KEY from the environment. */
  async resolveKey(): Promise<{ key: string | null; source: 'secret-store' | 'environment' | 'none' }> {
    let stored: string | null = null;
    try {
      stored = await this.secrets.get(GROQ_KEY_SECRET);
    } catch {
      stored = null;
    }
    if (stored && stored.trim()) return { key: stored.trim(), source: 'secret-store' };
    const fromEnv = this.runtime.env.GROQ_API_KEY?.trim();
    if (fromEnv) return { key: fromEnv, source: 'environment' };
    return { key: null, source: 'none' };
  }

  async status(): Promise<AiStatus> {
    const [settings, keyInfo, backend] = await Promise.all([this.settings.get(), this.resolveKey(), this.secrets.backendInfo()]);
    const fallbackModels = [...EMBEDDED_MODEL_FALLBACKS];
    const configuredModels = settings.ai.models.length > 0 ? settings.ai.models : fallbackModels;
    const models = configuredModels.includes(OSM_MODEL_ID) ? configuredModels : [OSM_MODEL_ID, ...configuredModels];
    const defaultModel = keyInfo.key !== null ? settings.ai.defaultModel || OSM_MODEL_ID : settings.ai.defaultModel || OSM_MODEL_ID;
    return {
      provider: 'groq',
      configured: true,
      source: keyInfo.source,
      defaultModel: models.includes(defaultModel) ? defaultModel : OSM_MODEL_ID,
      models,
      baseUrl: this.baseUrl(),
      secretStoreBackend: backend.name,
    };
  }

  /** Fetch available model IDs from the OpenAI-compatible `/models` endpoint. */
  private async fetchAvailableModels(apiKey: string): Promise<string[]> {
    const url = `${this.baseUrl()}/models`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) return [];
      const payload = (await response.json()) as { data?: Array<{ id?: unknown }> };
      const raw = Array.isArray(payload?.data) ? payload.data : [];
      const seen = new Set<string>();
      const models: string[] = [];
      for (const entry of raw) {
        if (typeof entry?.id !== 'string') continue;
        const id = entry.id.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        models.push(id);
      }
      models.sort((a, b) => a.localeCompare(b));
      return models;
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  private async syncModelsFromApi(apiKey: string): Promise<void> {
    const discovered = await this.fetchAvailableModels(apiKey);
    if (discovered.length === 0) return;
    const current = await this.settings.get();
    const defaultModel = discovered.includes(current.ai.defaultModel) ? current.ai.defaultModel : discovered[0]!;
    await this.settings.update({ ai: { models: discovered, defaultModel } });
  }

  async refreshModels(): Promise<AiStatus> {
    const keyInfo = await this.resolveKey();
    if (!keyInfo.key) {
      throw new AppError('Add an AI API key before refreshing models.', { code: ErrorCodes.AI_NOT_CONFIGURED, status: 400 });
    }
    await this.syncModelsFromApi(keyInfo.key);
    return this.status();
  }

  async setApiKey(rawKey: string): Promise<AiStatus> {
    const key = rawKey.trim();
    if (key.length < 10 || key.length > 500 || /\s/.test(key)) {
      throw AppError.validation('Enter a valid API key (10–500 characters, no whitespace).');
    }
    await this.secrets.set(GROQ_KEY_SECRET, key);
    await this.syncModelsFromApi(key);
    await this.activity.record({
      type: 'ai.key_set',
      entityType: 'ai',
      entityId: 'groq',
      summary: 'Stored the AI API key in the OS credential store',
    });
    return this.status();
  }

  async removeApiKey(): Promise<AiStatus> {
    const deleted = await this.secrets.delete(GROQ_KEY_SECRET);
    await this.activity.record({
      type: 'ai.key_removed',
      entityType: 'ai',
      entityId: 'groq',
      summary: deleted ? 'Removed the stored AI API key from the credential store' : 'No stored AI API key was present',
    });
    return this.status();
  }

  /* ------------------------------- conversations ------------------------------ */

  async listConversations(): Promise<Conversation[]> {
    const items = await this.database.collection<Conversation>('conversations').list();
    return items.sort(byNewest((item) => item.updatedAt));
  }

  async requireConversation(id: string): Promise<Conversation> {
    const conversation = await this.database.collection<Conversation>('conversations').get(id);
    if (!conversation) throw AppError.notFound('Conversation', id);
    return conversation;
  }

  getConversation(id: string): Promise<Conversation> {
    return this.requireConversation(id);
  }

  private async normalizeContext(current: ConversationContext, patch?: Partial<ConversationContext>): Promise<ConversationContext> {
    const projectId = patch?.projectId !== undefined ? patch.projectId : current.projectId;
    const repositoryId = patch?.repositoryId !== undefined ? patch.repositoryId : current.repositoryId;
    const rawFiles = patch?.files !== undefined ? patch.files : current.files;
    const files: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawFiles ?? []) {
      const normalized = normalizeContextPath(String(raw));
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      files.push(normalized);
    }
    if (projectId) {
      const project = await this.database.collection<{ id: string }>('projects').get(projectId);
      if (!project) throw AppError.validation(`Project '${projectId}' does not exist.`);
    }
    let repository: Repository | null = null;
    if (repositoryId) {
      repository = (await this.database.collection<Repository>('repositories').get(repositoryId)) ?? null;
      if (!repository) throw AppError.validation(`Repository '${repositoryId}' does not exist.`);
      if (projectId && repository.projectId && repository.projectId !== projectId) {
        throw AppError.validation('The selected repository belongs to a different project than the selected project.');
      }
    }
    if (files.length > 0) {
      if (!repository) throw AppError.validation('Select a repository before attaching files to the context.');
      if (!repository.local) {
        throw new AppError('The selected repository has no mapped local folder, so its files cannot be attached.', {
          code: ErrorCodes.REPOSITORY_NOT_MAPPED,
          status: 409,
        });
      }
    }
    return { projectId: projectId ?? null, repositoryId: repositoryId ?? null, files: files.slice(0, 50) };
  }

  async createConversation(input: ConversationCreateInput = {}): Promise<Conversation> {
    const parsed = parseOrThrow(ConversationCreateInputSchema, input ?? {}, 'Invalid conversation');
    const settings = await this.settings.get();
    const context = await this.normalizeContext(defaultContext(), parsed.context);
    const now = nowIso();
    const conversation: Conversation = {
      id: newId('conv'),
      title: parsed.title || 'New conversation',
      provider: 'groq',
      model: parsed.model || settings.ai.defaultModel,
      task: parsed.task ?? 'chat',
      messages: [],
      context,
      archived: false,
      createdAt: now,
      updatedAt: now,
    };
    await this.database.collection<Conversation>('conversations').insert(conversation);
    return conversation;
  }

  async updateConversation(id: string, input: ConversationUpdateInput): Promise<Conversation> {
    const patch = parseOrThrow(ConversationUpdateInputSchema, input, 'Invalid conversation update');
    const existing = await this.requireConversation(id);
    const context = patch.context !== undefined ? await this.normalizeContext(existing.context, patch.context) : existing.context;
    const updated: Conversation = {
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
      ...(patch.model !== undefined ? { model: patch.model || existing.model } : {}),
      ...(patch.task !== undefined ? { task: patch.task } : {}),
      context,
      updatedAt: nowIso(),
    };
    return this.database.collection<Conversation>('conversations').update(id, updated);
  }

  async removeConversation(id: string, confirm: unknown): Promise<{ deleted: boolean; id: string }> {
    const existing = await this.requireConversation(id);
    requireConfirm(confirm, `Deleting conversation '${existing.title}' and its messages is permanent. Pass confirm=true to proceed.`);
    await this.database.collection<Conversation>('conversations').remove(id);
    await this.activity.record({
      type: 'ai.conversation_deleted',
      entityType: 'conversation',
      entityId: id,
      summary: `Deleted AI conversation '${existing.title}'`,
    });
    return { deleted: true, id };
  }

  /* ----------------------------- context previewing --------------------------- */

  async previewContext(input: ContextSelection): Promise<AiContextInfo> {
    const parsed = parseOrThrow(ContextSelectionSchema, input ?? {}, 'Invalid context selection');
    const settings = await this.settings.get();
    const normalized = await this.normalizeContext(defaultContext(), {
      projectId: parsed.projectId ?? null,
      repositoryId: parsed.repositoryId ?? null,
      files: parsed.files ?? [],
    });
    const resolved = await this.context.buildContext(normalized, settings);
    return resolved.info;
  }

  /* ---------------------------------- chat ----------------------------------- */

  private async appendAssistantMessage(
    conversationId: string,
    message: AiMessage,
    model: string,
    context: ConversationContext | null,
  ): Promise<void> {
    await this.database.transaction(['conversations'], (tx) => {
      const col = tx.collection<Conversation>('conversations');
      const current = col.get(conversationId);
      if (!current) return;
      if (!current.messages.some((item) => item.id === message.id)) current.messages.push(message);
      current.messages = current.messages.slice(-MAX_STORED_MESSAGES);
      current.model = model;
      if (context) current.context = context;
      current.updatedAt = nowIso();
    });
  }

  private buildProviderMessages(priorMessages: AiMessage[], userText: string, systemPrompt: string): AiChatMessage[] {
    const history: AiChatMessage[] = [{ role: 'system', content: systemPrompt }];
    const eligible = priorMessages.filter(
      (message) => (message.role === 'user' || message.role === 'assistant') && message.content.trim().length > 0 && !message.error && !message.aborted,
    );
    for (const message of eligible.slice(-MAX_HISTORY_MESSAGES)) {
      history.push({ role: message.role as 'user' | 'assistant', content: truncate(message.content, MAX_HISTORY_CHARS) });
    }
    history.push({ role: 'user', content: userText });
    return history;
  }

  /**
   * Stream an AI answer as AiStreamEvent values. Events are yielded in real time:
   * meta → delta* → done | error. The user message and the assistant answer (or partial
   * answer on abort/error) are persisted in the conversation.
   */
  async *streamChat(input: AiChatInput, signal: AbortSignal): AsyncGenerator<AiStreamEvent, void, void> {
    const parsed = parseOrThrow(AiChatInputSchema, input, 'Invalid chat request');
    const settings: Settings = await this.settings.get();

    let existing: Conversation | null = null;
    if (parsed.conversationId) existing = await this.requireConversation(parsed.conversationId);
    const baseContext = existing ? existing.context : defaultContext();
    const context = await this.normalizeContext(baseContext, parsed.context);
    const model = parsed.model || existing?.model || settings.ai.defaultModel || OSM_MODEL_ID;
    const task: AiTask = parsed.task ?? 'chat';
    const isLocalOsm = model === OSM_MODEL_ID;

    const keyInfo = isLocalOsm ? { key: null, source: 'none' as const } : await this.resolveKey();
    if (!isLocalOsm && !keyInfo.key) {
      throw new AppError(
        'No external API key is configured. Add an API key on the AI page or switch the model to OSM 1.0 (Local).',
        { code: ErrorCodes.AI_NOT_CONFIGURED, status: 400 },
      );
    }

    // Build the explicit context selection before mutating any conversation data.
    const resolved = await this.context.buildContext(context, settings);
    const now = nowIso();
    const userMessage: AiMessage = {
      id: newId('msg'),
      role: 'user',
      content: parsed.message,
      task,
      model: null,
      createdAt: now,
      context: resolved.info,
      error: null,
      aborted: false,
    };
    const assistantMessageId = newId('msg');
    let conversation: Conversation;
    if (!existing) {
      const created: Conversation = {
        id: newId('conv'),
        title: compactTitle(parsed.message) || `New ${AI_TASK_LABELS[task]} conversation`,
        provider: 'groq',
        model,
        task,
        messages: [userMessage],
        context,
        archived: false,
        createdAt: now,
        updatedAt: now,
      };
      await this.database.collection<Conversation>('conversations').insert(created);
      conversation = created;
    } else {
      const conversationId = existing.id;
      conversation = await this.database.transaction(['conversations'], (tx) => {
        const col = tx.collection<Conversation>('conversations');
        const current = col.get(conversationId);
        if (!current) throw AppError.notFound('Conversation', conversationId);
        const wasEmpty = current.messages.length === 0;
        current.messages.push(userMessage);
        current.messages = current.messages.slice(-MAX_STORED_MESSAGES);
        current.context = context;
        current.model = model;
        current.task = task;
        current.updatedAt = now;
        if (wasEmpty && (current.title === 'New conversation' || !current.title.trim())) {
          current.title = compactTitle(parsed.message) || current.title;
        }
        return structuredClone(current);
      });
    }

    const priorMessages = conversation.messages.filter((message) => message.id !== userMessage.id);
    const systemPrompt = buildSystemPrompt(task, formatContextBlock(resolved.contents, resolved.info));
    const providerMessages = this.buildProviderMessages(priorMessages, parsed.message, systemPrompt);

    yield {
      type: 'meta',
      conversationId: conversation.id,
      userMessageId: userMessage.id,
      assistantMessageId,
      model,
      task,
      context: resolved.info,
    };

    // Built-in local self-improving model (OSM 1.0) — runs 100% offline with zero API keys.
    if (isLocalOsm) {
      const osmResult = await this.osm.answer(parsed.message);
      const chunks = osmResult.answer.match(/.{1,48}(\s|$)|\n+/g) ?? [osmResult.answer];
      for (const chunk of chunks) {
        if (signal.aborted) break;
        yield { type: 'delta', content: chunk };
      }
      const assistant: AiMessage = {
        id: assistantMessageId,
        role: 'assistant',
        content: osmResult.answer,
        task,
        model: OSM_MODEL_ID,
        createdAt: nowIso(),
        context: resolved.info,
        error: null,
        aborted: signal.aborted,
      };
      await this.appendAssistantMessage(conversation.id, assistant, OSM_MODEL_ID, context);
      yield {
        type: 'done',
        messageId: assistantMessageId,
        finishReason: signal.aborted ? 'aborted' : 'stop',
        usage: null,
        aborted: signal.aborted,
      };
      return;
    }

    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });

    const queue: string[] = [];
    let wake: (() => void) | null = null;
    let providerFinished = false;
    let providerResult: AiStreamResult | null = null;
    let providerError: unknown = null;
    const notify = (): void => {
      if (wake) {
        const resolve = wake;
        wake = null;
        resolve();
      }
    };

    let content = '';
    try {
      if (!controller.signal.aborted && keyInfo.key) {
        const providerPromise = this.provider
          .streamChat(
            {
              apiKey: keyInfo.key,
              baseUrl: this.baseUrl(),
              model,
              messages: providerMessages,
              temperature: settings.ai.temperature,
              maxTokens: settings.ai.maxTokens,
              signal: controller.signal,
            },
            (delta) => {
              if (delta) {
                queue.push(delta);
                notify();
              }
            },
          )
          .then((result) => {
            providerResult = result;
          })
          .catch((error: unknown) => {
            providerError = error;
          })
          .finally(() => {
            providerFinished = true;
            notify();
          });

        // Drain the delta queue as chunks arrive so the SSE client sees tokens in real time.
        for (;;) {
          if (queue.length > 0) {
            const delta = queue.shift() as string;
            content += delta;
            yield { type: 'delta', content: delta };
            continue;
          }
          if (providerFinished) break;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        await providerPromise;
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
    }

    const aborted = controller.signal.aborted || isAbortLike(providerError);
    if (aborted) {
      const assistant: AiMessage = {
        id: assistantMessageId,
        role: 'assistant',
        content,
        task,
        model,
        createdAt: nowIso(),
        context: resolved.info,
        error: content.length > 0 ? 'Generation cancelled.' : 'Generation cancelled before any content was produced.',
        aborted: true,
      };
      await this.appendAssistantMessage(conversation.id, assistant, model, context).catch(() => undefined);
      yield { type: 'done', messageId: assistantMessageId, finishReason: 'aborted', usage: null, aborted: true };
      return;
    }

    if (providerError) {
      const normalized = normalizeError(providerError);
      const appError =
        normalized.code === ErrorCodes.INTERNAL_ERROR
          ? new AppError(`The AI provider request failed: ${errorMessage(providerError)}`, { code: ErrorCodes.AI_PROVIDER_ERROR, status: 502 })
          : normalized;
      const assistant: AiMessage = {
        id: assistantMessageId,
        role: 'assistant',
        content,
        task,
        model,
        createdAt: nowIso(),
        context: resolved.info,
        error: appError.message,
        aborted: false,
      };
      await this.appendAssistantMessage(conversation.id, assistant, model, context).catch(() => undefined);
      yield { type: 'error', code: appError.code, message: appError.message };
      return;
    }

    const result = providerResult as AiStreamResult | null;
    const usage: AiUsage | null = result?.usage ?? null;
    const assistant: AiMessage = {
      id: assistantMessageId,
      role: 'assistant',
      content,
      task,
      model,
      createdAt: nowIso(),
      context: resolved.info,
      error: null,
      aborted: false,
    };
    await this.appendAssistantMessage(conversation.id, assistant, model, context);
    yield {
      type: 'done',
      messageId: assistantMessageId,
      finishReason: result?.finishReason ?? null,
      usage: usage ? { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens, totalTokens: usage.totalTokens } : null,
    };
  }
}
