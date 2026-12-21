import { Body, Controller, Delete, Get, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { AttachmentUploadInputSchema, type AttachmentUploadInput } from '@osmium/types';
import { ZodPipe } from '../common/zod.pipe';
import { parseConfirmFlag } from '../common/zod';
import { AttachmentsService } from './attachments.service';

@Controller('attachments')
export class AttachmentsController {
  constructor(private readonly attachments: AttachmentsService) {}

  @Get()
  list() {
    return this.attachments.list();
  }

  @Post()
  upload(@Body(new ZodPipe(AttachmentUploadInputSchema, 'Invalid attachment upload')) body: AttachmentUploadInput) {
    return this.attachments.upload(body);
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.attachments.get(id);
  }

  @Get(':id/download')
  async download(@Param('id') id: string, @Res() res: Response): Promise<void> {
    const { meta, buffer } = await this.attachments.readFile(id);
    const asciiName = meta.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    res.setHeader('Content-Type', meta.mimeType || 'application/octet-stream');
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(meta.filename)}`);
    res.end(buffer);
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.attachments.remove(id, parseConfirmFlag(confirm));
  }
}
