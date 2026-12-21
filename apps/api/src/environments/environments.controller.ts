import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import {
  EnvironmentCreateInputSchema,
  EnvironmentListQuerySchema,
  EnvironmentUpdateInputSchema,
  type EnvironmentCreateInput,
  type EnvironmentListQuery,
  type EnvironmentUpdateInput,
} from '@nexora/types';
import { ZodPipe } from '../common/zod.pipe';
import { parseConfirmFlag } from '../common/zod';
import { EnvironmentsService } from './environments.service';

function clampLimit(value: string | undefined, fallback = 50): number {
  const parsed = value ? Number.parseInt(value, 10) : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(500, Math.max(1, parsed));
}

@Controller('environments')
export class EnvironmentsController {
  constructor(private readonly environments: EnvironmentsService) {}

  @Get()
  list(@Query(new ZodPipe(EnvironmentListQuerySchema, 'Invalid environment filters')) query: EnvironmentListQuery) {
    return this.environments.list(query);
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.environments.get(id);
  }

  @Post()
  create(@Body(new ZodPipe(EnvironmentCreateInputSchema, 'Invalid environment')) body: EnvironmentCreateInput) {
    return this.environments.create(body);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body(new ZodPipe(EnvironmentUpdateInputSchema, 'Invalid environment update')) body: EnvironmentUpdateInput) {
    return this.environments.update(id, body);
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.environments.remove(id, parseConfirmFlag(confirm));
  }

  @Get(':id/checks')
  checks(@Param('id') id: string, @Query('limit') limit?: string) {
    return this.environments.checks(id, clampLimit(limit));
  }

  @Post(':id/check')
  check(@Param('id') id: string) {
    return this.environments.runCheck(id, 'manual');
  }
}
