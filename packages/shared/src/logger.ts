export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export interface LogRecord {
  time: string;
  level: Exclude<LogLevel, 'silent'>;
  scope: string;
  message: string;
  data?: Record<string, unknown>;
}

export type LogSink = (record: LogRecord) => void;

export interface Logger {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

function normalizeLevel(value: string | undefined): LogLevel {
  const lowered = (value ?? '').toLowerCase();
  if (lowered === 'debug' || lowered === 'info' || lowered === 'warn' || lowered === 'error' || lowered === 'silent') {
    return lowered;
  }
  return 'info';
}

export interface LoggerOptions {
  level?: LogLevel | string;
  sink?: LogSink;
  silent?: boolean;
}

function defaultSink(record: LogRecord): void {
  const line = `${record.time} ${record.level.toUpperCase().padEnd(5)} [${record.scope}] ${record.message}`;
  const payload = record.data && Object.keys(record.data).length > 0 ? ` ${safeStringify(record.data)}` : '';
  const method = record.level === 'error' ? console.error : record.level === 'warn' ? console.warn : record.level === 'debug' ? console.debug : console.log;
  method(`${line}${payload}`);
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, (_key, v) => (v instanceof Error ? { name: v.name, message: v.message, stack: v.stack } : v));
  } catch {
    return '"[unserializable]"';
  }
}

/** Create a small structured logger writing single-line records. */
export function createLogger(scope: string, options: LoggerOptions = {}): Logger {
  const configured = normalizeLevel(options.level ?? process.env.OSMIUM_LOG_LEVEL);
  const level: LogLevel = options.silent ? 'silent' : configured;
  const sink = options.sink ?? defaultSink;

  const emit = (recordLevel: Exclude<LogLevel, 'silent'>, message: string, data?: Record<string, unknown>): void => {
    if (LEVEL_WEIGHT[recordLevel] < LEVEL_WEIGHT[level]) return;
    sink({ time: new Date().toISOString(), level: recordLevel, scope, message, data });
  };

  return {
    debug: (message, data) => emit('debug', message, data),
    info: (message, data) => emit('info', message, data),
    warn: (message, data) => emit('warn', message, data),
    error: (message, data) => emit('error', message, data),
    child: (childScope) => createLogger(`${scope}:${childScope}`, { ...options, level }),
  };
}
