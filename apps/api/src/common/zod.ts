import { z } from 'zod';
import { AppError, ErrorCodes } from '@osmium/shared';
import { DatabaseError, isDatabaseError } from '@osmium/json-database';

/** Convert a Zod error into a compact list of `{ path, message }` entries. */
export function zodIssues(error: z.ZodError): Array<{ path: string; message: string; code?: string }> {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.') || '(root)',
    message: issue.message,
    code: issue.code,
  }));
}

export function zodToAppError(error: z.ZodError, prefix = 'Validation failed'): AppError {
  const issues = zodIssues(error);
  const first = issues[0];
  const summary = first ? `${prefix}: ${first.path} — ${first.message}` : prefix;
  return new AppError(summary, { code: ErrorCodes.VALIDATION_FAILED, status: 400, details: { issues } });
}

/** Parse with a Zod schema or throw a 400 VALIDATION_FAILED AppError. */
export function parseOrThrow<T extends z.ZodType>(schema: T, value: unknown, prefix?: string): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw zodToAppError(result.error, prefix);
  return result.data as z.infer<T>;
}

/** Map a JSON database error to an AppError with an appropriate HTTP status. */
export function mapDatabaseError(error: DatabaseError): AppError {
  const statusByCode: Record<string, number> = {
    DATABASE_NOT_FOUND: 404,
    DATABASE_CONFLICT: 409,
    DATABASE_VALIDATION_FAILED: 400,
    DATABASE_IMPORT_INVALID: 400,
    DATABASE_SCHEMA_TOO_NEW: 409,
    DATABASE_LOCK_TIMEOUT: 503,
    DATABASE_MIGRATION_FAILED: 500,
    DATABASE_TX_INACTIVE: 500,
    DATABASE_IO_ERROR: 500,
  };
  const status = statusByCode[error.code] ?? 500;
  return new AppError(error.message, { code: error.code, status, details: error.details, cause: error });
}

/** Normalize any thrown value into an AppError. */
export function normalizeError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (isDatabaseError(error)) return mapDatabaseError(error);
  if (error instanceof z.ZodError) return zodToAppError(error);
  return AppError.internal('An unexpected error occurred.', error);
}

/** Require `confirm === true` for destructive operations; throw 409 CONFIRMATION_REQUIRED otherwise. */
export function requireConfirm(confirm: unknown, message = 'This operation requires explicit confirmation.'): void {
  if (confirm !== true) {
    throw new AppError(message, { code: ErrorCodes.CONFIRMATION_REQUIRED, status: 409 });
  }
}

/** Parse a `confirm` flag that may arrive as a boolean in a body or `'true'` in a query string. */
export function parseConfirmFlag(value: unknown): boolean {
  return value === true || value === 'true' || value === '1' || value === 1;
}
