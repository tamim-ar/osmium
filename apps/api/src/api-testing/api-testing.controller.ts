import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import {
  ApiCollectionCreateInputSchema,
  ApiCollectionUpdateInputSchema,
  ApiRequestDraftSchema,
  ApiSendInputSchema,
  type ApiCollectionCreateInput,
  type ApiCollectionUpdateInput,
  type ApiRequestDraft,
  type ApiSendInput,
} from '@osmium/types';
import { ZodPipe } from '../common/zod.pipe';
import { parseConfirmFlag } from '../common/zod';
import { RateLimit } from '../common/rate-limit.guard';
import { ApiTestingService } from './api-testing.service';

function clampLimit(value: string | undefined, fallback = 100): number {
  const parsed = value ? Number.parseInt(value, 10) : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(500, Math.max(1, parsed));
}

@Controller('api-testing')
export class ApiTestingController {
  constructor(private readonly apiTesting: ApiTestingService) {}

  @Get('collections')
  listCollections() {
    return this.apiTesting.list();
  }

  @Post('collections')
  createCollection(@Body(new ZodPipe(ApiCollectionCreateInputSchema, 'Invalid API collection')) body: ApiCollectionCreateInput) {
    return this.apiTesting.create(body);
  }

  @Get('collections/:id')
  getCollection(@Param('id') id: string) {
    return this.apiTesting.get(id);
  }

  @Patch('collections/:id')
  updateCollection(@Param('id') id: string, @Body(new ZodPipe(ApiCollectionUpdateInputSchema, 'Invalid API collection update')) body: ApiCollectionUpdateInput) {
    return this.apiTesting.update(id, body);
  }

  @Delete('collections/:id')
  removeCollection(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.apiTesting.remove(id, parseConfirmFlag(confirm));
  }

  @Post('collections/:id/requests')
  upsertRequest(@Param('id') id: string, @Body(new ZodPipe(ApiRequestDraftSchema, 'Invalid API request')) body: ApiRequestDraft) {
    return this.apiTesting.upsertRequest(id, body);
  }

  @Delete('collections/:id/requests/:requestId')
  removeRequest(@Param('id') id: string, @Param('requestId') requestId: string, @Query('confirm') confirm?: string) {
    return this.apiTesting.removeRequest(id, requestId, parseConfirmFlag(confirm));
  }

  @Post('send')
  @RateLimit({ limit: 120, windowMs: 60_000 })
  send(@Body(new ZodPipe(ApiSendInputSchema, 'Invalid API request')) body: ApiSendInput) {
    return this.apiTesting.send(body);
  }

  @Get('history')
  history(@Query('collectionId') collectionId?: string, @Query('limit') limit?: string) {
    return this.apiTesting.history({ collectionId: collectionId || undefined, limit: clampLimit(limit) });
  }

  @Delete('history')
  clearHistory(@Query('confirm') confirm?: string, @Query('collectionId') collectionId?: string) {
    return this.apiTesting.clearHistory(parseConfirmFlag(confirm), collectionId || undefined);
  }
}
