import { Body, Controller, Delete, Get, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  JobCreateInputSchema,
  JobListQuerySchema,
  type JobCreateInput,
  type JobListQuery,
} from '@nexora/types';
import { ZodPipe } from '../common/zod.pipe';
import { parseConfirmFlag } from '../common/zod';
import { RateLimit } from '../common/rate-limit.guard';
import { JobsService, type JobRetryInput } from './jobs.service';
import { z } from 'zod';

const JobRetryBodySchema = z
  .object({
    name: z.string().trim().min(1).max(160).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .default({});

function toInt(value: string | undefined, fallback: number): number {
  const parsed = value ? Number.parseInt(value, 10) : NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

@Controller('jobs')
export class JobsController {
  constructor(private readonly jobs: JobsService) {}

  @Get()
  list(@Query(new ZodPipe(JobListQuerySchema, 'Invalid job filters')) query: JobListQuery) {
    return this.jobs.list(query);
  }

  @Post()
  @RateLimit({ limit: 60, windowMs: 60_000 })
  create(@Body(new ZodPipe(JobCreateInputSchema, 'Invalid job')) body: JobCreateInput) {
    return this.jobs.create(body);
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.jobs.get(id);
  }

  @Post(':id/sync')
  sync(@Param('id') id: string) {
    return this.jobs.sync(id);
  }

  @Post(':id/cancel')
  cancel(@Param('id') id: string) {
    return this.jobs.cancel(id);
  }

  @Post(':id/retry')
  retry(@Param('id') id: string, @Body(new ZodPipe(JobRetryBodySchema, 'Invalid retry request')) body: JobRetryInput) {
    return this.jobs.retry(id, body);
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.jobs.remove(id, parseConfirmFlag(confirm));
  }

  @Get(':id/logs')
  logs(@Param('id') id: string, @Query('offset') offset?: string, @Query('limit') limit?: string) {
    const offsetValue = Math.max(0, toInt(offset, 0));
    const limitValue = Math.min(262_144, Math.max(1, toInt(limit, 65_536)));
    return this.jobs.logs(id, offsetValue, limitValue);
  }

  @Get(':id/artifacts/:name')
  async artifact(@Param('id') id: string, @Param('name') name: string, @Res() res: Response): Promise<void> {
    const file = await this.jobs.artifact(id, name);
    const safeAscii = file.filename.replace(/[^A-Za-z0-9._-]/g, '_') || 'artifact';
    res.setHeader('Content-Type', file.contentType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', String(file.buffer.length));
    res.end(file.buffer);
  }
}
