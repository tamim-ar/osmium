import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppError, ErrorCodes } from '@osmium/shared';
import type { Request, Response } from 'express';

export interface RateLimitOptions {
  /** Maximum number of requests in the window. */
  limit: number;
  windowMs: number;
}

export const RATE_LIMIT_KEY = 'osmium:rate-limit';

/** Attach a stricter rate limit to a route handler or controller. */
export const RateLimit = (options: RateLimitOptions) => SetMetadata(RATE_LIMIT_KEY, options);

interface Bucket {
  count: number;
  resetAt: number;
}

const DEFAULT_LIMIT: RateLimitOptions = { limit: 3000, windowMs: 60_000 };

/**
 * Small in-memory fixed-window rate limiter keyed by client address and route bucket.
 * The API only listens on loopback, so this protects against runaway UI loops and
 * brute-force attempts on pairing endpoints rather than remote abuse.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const handler = context.getHandler();
    const cls = context.getClass();
    const options = this.reflector.getAllAndOverride<RateLimitOptions | undefined>(RATE_LIMIT_KEY, [handler, cls]) ?? DEFAULT_LIMIT;
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const now = Date.now();
    const ip = req.ip ?? req.socket.remoteAddress ?? 'local';
    const scope = `${cls.name}.${handler.name}`;
    const key = `${scope}|${ip}`;
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + options.windowMs };
      this.buckets.set(key, bucket);
      if (this.buckets.size > 5000) this.prune(now);
    }
    bucket.count += 1;
    const remaining = Math.max(0, options.limit - bucket.count);
    res.setHeader('X-RateLimit-Limit', String(options.limit));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));
    if (bucket.count > options.limit) {
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      throw new AppError(`Too many requests. Try again in ${retryAfter} second(s).`, {
        code: ErrorCodes.RATE_LIMITED,
        status: 429,
        details: { retryAfterSeconds: retryAfter, limit: options.limit, windowMs: options.windowMs },
      });
    }
    return true;
  }

  private prune(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
  }
}
