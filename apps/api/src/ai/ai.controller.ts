import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import {
  AiChatInputSchema,
  ConversationCreateInputSchema,
  ConversationUpdateInputSchema,
  OsmFeedbackInputSchema,
  OsmMemoryCreateInputSchema,
  type AiChatInput,
  type ConversationCreateInput,
  type ConversationUpdateInput,
  type OsmFeedbackInput,
  type OsmMemoryCreateInput,
} from '@nexora/types';
import { ZodPipe } from '../common/zod.pipe';
import { normalizeError, parseConfirmFlag } from '../common/zod';
import { RateLimit } from '../common/rate-limit.guard';
import { ContextSelectionSchema, type ContextSelection } from './ai-context.service';
import { AiService } from './ai.service';
import { OsmLocalModelService } from './osm-local-model.service';

const ApiKeySchema = z.object({
  apiKey: z.string().trim().min(10, 'The API key looks too short').max(500),
});
const AddApiKeySchema = z.object({
  label: z.string().trim().max(80).optional(),
  apiKey: z.string().trim().min(10, 'The API key looks too short').max(500),
  baseUrl: z.string().trim().max(300).optional(),
});
const CreateConversationBodySchema = ConversationCreateInputSchema.default({});
const UpdateConversationBodySchema = ConversationUpdateInputSchema.refine((value) => Object.keys(value).length > 0, {
  message: 'Provide at least one field to update',
});

@Controller('ai')
export class AiController {
  constructor(
    private readonly ai: AiService,
    private readonly osm: OsmLocalModelService,
  ) {}

  @Get('status')
  status() {
    return this.ai.status();
  }

  @Put('key')
  setKey(@Body(new ZodPipe(ApiKeySchema, 'Invalid API key')) body: { apiKey: string }) {
    return this.ai.setApiKey(body.apiKey);
  }

  @Get('keys')
  listKeys() {
    return this.ai.listKeys();
  }

  @Post('keys')
  addKey(@Body(new ZodPipe(AddApiKeySchema, 'Invalid API key')) body: { label?: string; apiKey: string; baseUrl?: string }) {
    return this.ai.addKey(body);
  }

  @Post('keys/:id/refresh')
  refreshKey(@Param('id') id: string) {
    return this.ai.refreshKeyModels(id);
  }

  @Delete('keys/:id')
  deleteKey(@Param('id') id: string) {
    return this.ai.deleteKey(id);
  }

  @Post('models/refresh')
  refreshModels() {
    return this.ai.refreshModels();
  }

  /* --------------------------- OSM 1.0 local memory --------------------------- */

  @Get('osm/memory')
  listOsmMemory() {
    return this.osm.listMemory();
  }

  @Post('osm/memory')
  teachOsm(@Body(new ZodPipe(OsmMemoryCreateInputSchema, 'Invalid OSM 1.0 memory entry')) body: OsmMemoryCreateInput) {
    return this.osm.teach(body);
  }

  @Post('osm/memory/:id/feedback')
  feedbackOsmMemory(@Param('id') id: string, @Body(new ZodPipe(OsmFeedbackInputSchema, 'Invalid feedback')) body: OsmFeedbackInput) {
    return this.osm.recordFeedback(id, body);
  }

  @Post('osm/feedback')
  feedbackOsmAnswer(@Body(new ZodPipe(OsmFeedbackInputSchema, 'Invalid feedback')) body: OsmFeedbackInput) {
    return this.osm.recordAnswerFeedback(body);
  }

  @Delete('osm/memory/:id')
  deleteOsmMemory(@Param('id') id: string) {
    return this.osm.deleteMemory(id);
  }

  @Delete('key')
  removeKey() {
    return this.ai.removeApiKey();
  }

  @Post('context/preview')
  @RateLimit({ limit: 120, windowMs: 60_000 })
  previewContext(@Body(new ZodPipe(ContextSelectionSchema, 'Invalid context selection')) body: ContextSelection) {
    return this.ai.previewContext(body);
  }

  @Get('conversations')
  listConversations() {
    return this.ai.listConversations();
  }

  @Post('conversations')
  createConversation(@Body(new ZodPipe(CreateConversationBodySchema, 'Invalid conversation')) body: ConversationCreateInput) {
    return this.ai.createConversation(body ?? {});
  }

  @Get('conversations/:id')
  getConversation(@Param('id') id: string) {
    return this.ai.getConversation(id);
  }

  @Patch('conversations/:id')
  updateConversation(@Param('id') id: string, @Body(new ZodPipe(UpdateConversationBodySchema, 'Invalid conversation update')) body: ConversationUpdateInput) {
    return this.ai.updateConversation(id, body);
  }

  @Delete('conversations/:id')
  removeConversation(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.ai.removeConversation(id, parseConfirmFlag(confirm));
  }

  /**
   * Streaming chat endpoint (Server-Sent Events). Each SSE `data:` line is a JSON
   * AiStreamEvent: `meta`, repeated `delta`, then `done` or `error`.
   */
  @Post('chat')
  @RateLimit({ limit: 30, windowMs: 60_000 })
  async chat(
    @Body(new ZodPipe(AiChatInputSchema, 'Invalid chat request')) body: AiChatInput,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const controller = new AbortController();
    const onClose = (): void => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);
    req.on('aborted', () => controller.abort());

    const send = (event: unknown): void => {
      if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      for await (const event of this.ai.streamChat(body, controller.signal)) {
        send(event);
      }
    } catch (error) {
      const appError = normalizeError(error);
      send({ type: 'error', code: appError.code, message: appError.message });
    } finally {
      res.off('close', onClose);
      if (!res.writableEnded) res.end();
    }
  }
}
