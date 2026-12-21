export const API_BASE_URL = (process.env.NEXT_PUBLIC_OSMIUM_API_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');

export interface ApiErrorEnvelope {
  statusCode: number;
  code: string;
  message: string;
  details?: unknown;
  path?: string;
  timestamp?: string;
}

export class ApiClientError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(envelope: ApiErrorEnvelope) {
    super(envelope.message || `API request failed (HTTP ${envelope.statusCode}).`);
    this.name = 'ApiClientError';
    this.statusCode = envelope.statusCode;
    this.code = envelope.code;
    this.details = envelope.details;
  }
}

export async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const url = `${API_BASE_URL}${path.startsWith('/') ? path : `/${path}`}`;
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(url, {
    ...init,
    headers,
    cache: 'no-store',
  });

  if (!response.ok) {
    let envelope: ApiErrorEnvelope = {
      statusCode: response.status,
      code: 'HTTP_ERROR',
      message: `Request failed with status ${response.status}.`,
    };
    try {
      const json = (await response.json()) as Partial<ApiErrorEnvelope>;
      envelope = {
        statusCode: json.statusCode ?? response.status,
        code: json.code ?? 'HTTP_ERROR',
        message: json.message ?? envelope.message,
        details: json.details,
        path: json.path,
        timestamp: json.timestamp,
      };
    } catch {
      // keep fallback envelope
    }
    throw new ApiClientError(envelope);
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export const api = {
  get: <T>(path: string) => apiRequest<T>(path, { method: 'GET' }),
  post: <T>(path: string, body?: unknown) =>
    apiRequest<T>(path, { method: 'POST', body: body !== undefined ? JSON.stringify(body) : undefined }),
  patch: <T>(path: string, body?: unknown) =>
    apiRequest<T>(path, { method: 'PATCH', body: body !== undefined ? JSON.stringify(body) : undefined }),
  put: <T>(path: string, body?: unknown) =>
    apiRequest<T>(path, { method: 'PUT', body: body !== undefined ? JSON.stringify(body) : undefined }),
  delete: <T>(path: string) => apiRequest<T>(path, { method: 'DELETE' }),
};
