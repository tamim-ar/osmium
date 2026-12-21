import { AppError, ErrorCodes } from '@osmium/shared';

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AiUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface AiStreamResult {
  finishReason: string | null;
  usage: AiUsage | null;
}

export interface AiStreamRequest {
  apiKey: string;
  baseUrl: string;
  model: string;
  messages: AiChatMessage[];
  temperature: number;
  maxTokens: number;
  signal: AbortSignal;
}

/** Provider abstraction: OSMIUM uses Groq as its only AI provider, behind this interface. */
export interface AiProvider {
  readonly id: 'groq';
  streamChat(request: AiStreamRequest, onDelta: (text: string) => void): Promise<AiStreamResult>;
}

export const AI_PROVIDER = Symbol('OSMIUM_AI_PROVIDER');

interface GroqErrorBody {
  error?: { message?: string; type?: string; code?: string } | string;
  message?: string;
}

function providerErrorMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const typed = body as GroqErrorBody;
  if (typeof typed.error === 'string') return typed.error;
  if (typed.error && typeof typed.error === 'object' && typeof typed.error.message === 'string') return typed.error.message;
  if (typeof typed.message === 'string') return typed.message;
  return null;
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  const name = (error as { name?: string } | null)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}

function toAppErrorFromStatus(status: number, providerMessage: string | null): AppError {
  const detail = providerMessage ? ` Groq said: ${providerMessage.slice(0, 400)}` : '';
  if (status === 401 || status === 403) {
    return new AppError(`Groq rejected the API key. Check the key in Settings → AI.${detail}`, { code: ErrorCodes.AI_PROVIDER_ERROR, status: 502 });
  }
  if (status === 429) {
    return new AppError(`Groq rate limit reached. Wait a moment and try again.${detail}`, { code: ErrorCodes.AI_RATE_LIMITED, status: 429 });
  }
  if (status === 400 || status === 404 || status === 413 || status === 422) {
    return new AppError(`Groq could not process the request (model or parameters may be invalid).${detail}`, { code: ErrorCodes.AI_PROVIDER_ERROR, status: 400 });
  }
  return new AppError(`Groq request failed (HTTP ${status}).${detail}`, { code: ErrorCodes.AI_PROVIDER_ERROR, status: 502 });
}

/**
 * Groq provider using the OpenAI-compatible streaming chat completions endpoint.
 * Parses Server-Sent Events incrementally and never buffers the whole answer.
 */
export class GroqProvider implements AiProvider {
  readonly id = 'groq' as const;

  async streamChat(request: AiStreamRequest, onDelta: (text: string) => void): Promise<AiStreamResult> {
    const url = `${request.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${request.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          model: request.model,
          messages: request.messages,
          temperature: request.temperature,
          max_tokens: request.maxTokens,
          stream: true,
        }),
        signal: request.signal,
      });
    } catch (error) {
      if (isAbortError(error, request.signal)) throw error;
      throw new AppError(
        `Could not reach Groq at ${request.baseUrl}. Check your internet connection and try again.`,
        { code: ErrorCodes.AI_PROVIDER_ERROR, status: 502, details: { cause: (error as Error).message } },
      );
    }

    if (!response.ok) {
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        try {
          body = { message: await response.text() };
        } catch {
          body = null;
        }
      }
      throw toAppErrorFromStatus(response.status, providerErrorMessage(body));
    }
    if (!response.body) {
      throw new AppError('Groq returned an empty response stream.', { code: ErrorCodes.AI_PROVIDER_ERROR, status: 502 });
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let finishReason: string | null = null;
    let usage: AiUsage | null = null;
    let done = false;

    const handleLine = (rawLine: string): boolean => {
      const line = rawLine.trim();
      if (!line || line.startsWith(':')) return false;
      if (!line.startsWith('data:')) return false;
      const data = line.slice(5).trim();
      if (!data) return false;
      if (data === '[DONE]') return true;
      let payload: {
        choices?: Array<{ delta?: { content?: unknown }; finish_reason?: string | null }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
        error?: unknown;
      };
      try {
        payload = JSON.parse(data) as typeof payload;
      } catch {
        return false;
      }
      if (payload.error) {
        const message = providerErrorMessage({ error: payload.error }) ?? 'Groq reported an error while streaming.';
        throw new AppError(`Groq stream error: ${message.slice(0, 400)}`, { code: ErrorCodes.AI_PROVIDER_ERROR, status: 502 });
      }
      const choice = payload.choices?.[0];
      const content = choice?.delta?.content;
      if (typeof content === 'string' && content.length > 0) onDelta(content);
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (payload.usage) {
        usage = {
          promptTokens: payload.usage.prompt_tokens,
          completionTokens: payload.usage.completion_tokens,
          totalTokens: payload.usage.total_tokens,
        };
      }
      return false;
    };

    try {
      while (!done) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIndex = buffer.indexOf('\n');
        while (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
          buffer = buffer.slice(newlineIndex + 1);
          if (handleLine(line)) {
            done = true;
            break;
          }
          newlineIndex = buffer.indexOf('\n');
        }
      }
      if (!done && buffer.trim()) handleLine(buffer);
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (isAbortError(error, request.signal)) throw error;
      throw new AppError(`The connection to Groq was interrupted: ${(error as Error).message}`, {
        code: ErrorCodes.AI_PROVIDER_ERROR,
        status: 502,
      });
    } finally {
      try {
        await reader.cancel();
      } catch {
        // The stream may already be closed; nothing to clean up.
      }
    }

    return { finishReason, usage };
  }
}
