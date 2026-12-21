/** Machine-readable application error codes used across API, engine and UI. */
export const ErrorCodes = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  INVALID_TRANSITION: 'INVALID_TRANSITION',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  CONFIRMATION_REQUIRED: 'CONFIRMATION_REQUIRED',
  FORBIDDEN: 'FORBIDDEN',
  UNAUTHORIZED: 'UNAUTHORIZED',
  BAD_REQUEST: 'BAD_REQUEST',
  RATE_LIMITED: 'RATE_LIMITED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',

  SECRET_STORE_UNAVAILABLE: 'SECRET_STORE_UNAVAILABLE',
  SECRET_NOT_FOUND: 'SECRET_NOT_FOUND',

  DATABASE_CORRUPTED: 'DATABASE_CORRUPTED',
  DATABASE_LOCK_TIMEOUT: 'DATABASE_LOCK_TIMEOUT',
  DATABASE_MIGRATION_FAILED: 'DATABASE_MIGRATION_FAILED',

  GITHUB_NOT_CONNECTED: 'GITHUB_NOT_CONNECTED',
  GITHUB_AUTH_FAILED: 'GITHUB_AUTH_FAILED',
  GITHUB_RATE_LIMITED: 'GITHUB_RATE_LIMITED',
  GITHUB_NOT_FOUND: 'GITHUB_NOT_FOUND',
  GITHUB_API_ERROR: 'GITHUB_API_ERROR',
  GITHUB_DEVICE_FLOW_UNAVAILABLE: 'GITHUB_DEVICE_FLOW_UNAVAILABLE',

  ENGINE_UNAVAILABLE: 'ENGINE_UNAVAILABLE',
  ENGINE_ERROR: 'ENGINE_ERROR',
  ENGINE_TIMEOUT: 'ENGINE_TIMEOUT',
  CAPABILITY_UNAVAILABLE: 'CAPABILITY_UNAVAILABLE',

  GIT_NOT_A_REPOSITORY: 'GIT_NOT_A_REPOSITORY',
  GIT_COMMAND_FAILED: 'GIT_COMMAND_FAILED',
  GIT_DIRTY_WORKING_TREE: 'GIT_DIRTY_WORKING_TREE',
  GIT_CONFLICT: 'GIT_CONFLICT',
  GIT_DIVERGED: 'GIT_DIVERGED',
  GIT_AUTH_FAILED: 'GIT_AUTH_FAILED',
  GIT_TIMEOUT: 'GIT_TIMEOUT',
  REPOSITORY_NOT_MAPPED: 'REPOSITORY_NOT_MAPPED',
  PATH_NOT_ALLOWED: 'PATH_NOT_ALLOWED',

  AI_NOT_CONFIGURED: 'AI_NOT_CONFIGURED',
  AI_PROVIDER_ERROR: 'AI_PROVIDER_ERROR',
  AI_RATE_LIMITED: 'AI_RATE_LIMITED',
  AI_CONTEXT_TOO_LARGE: 'AI_CONTEXT_TOO_LARGE',
  AI_ABORTED: 'AI_ABORTED',

  JOB_NOT_FOUND: 'JOB_NOT_FOUND',
  JOB_NOT_CANCELLABLE: 'JOB_NOT_CANCELLABLE',
  JOB_LIMIT_REACHED: 'JOB_LIMIT_REACHED',

  PAIRING_CODE_INVALID: 'PAIRING_CODE_INVALID',
  PAIRING_CODE_EXPIRED: 'PAIRING_CODE_EXPIRED',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export interface AppErrorOptions {
  code?: string;
  status?: number;
  details?: unknown;
  cause?: unknown;
}

/**
 * Application-level error carrying an HTTP status and stable machine-readable code.
 * Services throw AppError; the NestJS exception filter maps it to a JSON response.
 */
export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;
  readonly expose: boolean;

  constructor(message: string, options: AppErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AppError';
    this.code = options.code ?? ErrorCodes.INTERNAL_ERROR;
    this.status = options.status ?? 500;
    this.details = options.details;
    this.expose = this.status < 500 || options.code !== undefined;
  }

  static notFound(entity: string, id?: string): AppError {
    return new AppError(id ? `${entity} '${id}' was not found.` : `${entity} was not found.`, {
      code: ErrorCodes.NOT_FOUND,
      status: 404,
    });
  }

  static badRequest(message: string, details?: unknown, code: string = ErrorCodes.BAD_REQUEST): AppError {
    return new AppError(message, { code, status: 400, details });
  }

  static conflict(message: string, code: string = ErrorCodes.CONFLICT, details?: unknown): AppError {
    return new AppError(message, { code, status: 409, details });
  }

  static forbidden(message: string, code: string = ErrorCodes.FORBIDDEN): AppError {
    return new AppError(message, { code, status: 403 });
  }

  static validation(message: string, details?: unknown): AppError {
    return new AppError(message, { code: ErrorCodes.VALIDATION_FAILED, status: 400, details });
  }

  static internal(message = 'An unexpected error occurred.', cause?: unknown): AppError {
    return new AppError(message, { code: ErrorCodes.INTERNAL_ERROR, status: 500, cause });
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError || (typeof error === 'object' && error !== null && (error as { name?: string }).name === 'AppError' && 'code' in error && 'status' in error);
}

export function toAppError(error: unknown): AppError {
  if (isAppError(error)) return error;
  if (error instanceof Error) {
    return new AppError(error.message, { code: ErrorCodes.INTERNAL_ERROR, status: 500, cause: error });
  }
  return new AppError(String(error), { code: ErrorCodes.INTERNAL_ERROR, status: 500 });
}
