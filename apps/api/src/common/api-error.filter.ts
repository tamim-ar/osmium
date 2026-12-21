import { Catch, HttpException, Logger, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ZodError } from 'zod';
import { isDatabaseError } from '@osmium/json-database';
import { normalizeError } from './zod';

/**
 * Converts every thrown value into the stable OSMIUM error envelope:
 * `{ statusCode, code, message, details?, path, timestamp }`.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('ApiError');

  catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() !== 'http') throw exception;
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();

    let status = 500;
    let code = 'INTERNAL_ERROR';
    let message = 'An unexpected error occurred.';
    let details: unknown;

    if (exception instanceof ZodError) {
      status = 400;
      code = 'VALIDATION_FAILED';
      message = 'Request validation failed.';
      details = exception.issues;
    } else if (isDatabaseError(exception)) {
      const mapped = normalizeError(exception);
      status = mapped.status;
      code = mapped.code;
      message = mapped.message;
      details = mapped.details;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const response = exception.getResponse();
      if (typeof response === 'string') {
        message = response;
        code = httpStatusToCode(status);
      } else if (response && typeof response === 'object') {
        const body = response as Record<string, unknown>;
        const rawMessage = body.message;
        message = Array.isArray(rawMessage) ? rawMessage.map(String).join('; ') : typeof rawMessage === 'string' ? rawMessage : exception.message;
        code = typeof body.code === 'string' ? body.code : httpStatusToCode(status);
        details = body.details ?? (Array.isArray(rawMessage) ? rawMessage : undefined);
      }
      if (status === 413) {
        code = 'PAYLOAD_TOO_LARGE';
        message = 'Request body is too large.';
      } else if (status === 400 && /Unexpected token|JSON|entity\.parse|Unexpected end/i.test(message)) {
        code = 'BAD_REQUEST';
        message = 'Request body is not valid JSON.';
      } else if (status === 404 && code === 'NOT_FOUND' && message.startsWith('Cannot ')) {
        message = `Route ${req.method} ${req.path} was not found.`;
      }
    } else if (isBodyTooLargeError(exception)) {
      status = 413;
      code = 'PAYLOAD_TOO_LARGE';
      message = 'Request body is too large.';
    } else {
      const mapped = normalizeError(exception);
      status = mapped.status;
      code = mapped.code;
      message = status >= 500 && mapped.message === 'An unexpected error occurred.' ? mapped.message : mapped.expose || status < 500 ? mapped.message : 'An unexpected error occurred.';
      details = mapped.details;
      if (status >= 500) this.logger.error(`${req.method} ${req.path} failed: ${(exception as Error)?.stack ?? String(exception)}`);
    }

    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    res.status(status).json({
      statusCode: status,
      code,
      message,
      ...(details !== undefined ? { details } : {}),
      path: req.path,
      timestamp: new Date().toISOString(),
    });
  }
}

function httpStatusToCode(status: number): string {
  switch (status) {
    case 400:
      return 'BAD_REQUEST';
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'CONFLICT';
    case 413:
      return 'PAYLOAD_TOO_LARGE';
    case 429:
      return 'RATE_LIMITED';
    default:
      return status >= 500 ? 'INTERNAL_ERROR' : 'ERROR';
  }
}

function isBodyTooLargeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { type?: string; status?: number; statusCode?: number };
  return candidate.type === 'entity.too.large' || candidate.status === 413 || candidate.statusCode === 413;
}
