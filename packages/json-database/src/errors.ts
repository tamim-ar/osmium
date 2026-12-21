export type DatabaseErrorCode =
  | 'DATABASE_CORRUPTED'
  | 'DATABASE_LOCK_TIMEOUT'
  | 'DATABASE_MIGRATION_FAILED'
  | 'DATABASE_VALIDATION_FAILED'
  | 'DATABASE_SCHEMA_TOO_NEW'
  | 'DATABASE_IO_ERROR'
  | 'DATABASE_NOT_FOUND'
  | 'DATABASE_CONFLICT'
  | 'DATABASE_TX_INACTIVE'
  | 'DATABASE_IMPORT_INVALID';

/** Error thrown by the storage engine. `code` is stable and machine-readable. */
export class DatabaseError extends Error {
  readonly code: DatabaseErrorCode;
  readonly collection?: string;
  readonly details?: unknown;

  constructor(code: DatabaseErrorCode, message: string, options: { collection?: string; details?: unknown; cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'DatabaseError';
    this.code = code;
    this.collection = options.collection;
    this.details = options.details;
  }
}

export function isDatabaseError(error: unknown): error is DatabaseError {
  return error instanceof DatabaseError;
}
