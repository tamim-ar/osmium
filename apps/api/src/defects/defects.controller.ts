import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  DefectCommentInputSchema,
  DefectCreateInputSchema,
  DefectListQuerySchema,
  DefectStatusChangeInputSchema,
  DefectUpdateInputSchema,
  type DefectCommentInput,
  type DefectCreateInput,
  type DefectListQuery,
  type DefectStatusChangeInput,
  type DefectUpdateInput,
} from '@osmium/types';
import { ZodPipe } from '../common/zod.pipe';
import { parseConfirmFlag } from '../common/zod';
import { DefectsService } from './defects.service';

const DefectStatsQuerySchema = z.object({
  projectId: z.string().optional(),
  days: z.coerce.number().int().min(1).max(365).optional(),
});

@Controller('defects')
export class DefectsController {
  constructor(private readonly defects: DefectsService) {}

  @Get()
  list(@Query(new ZodPipe(DefectListQuerySchema, 'Invalid defect filters')) query: DefectListQuery) {
    return this.defects.list(query);
  }

  @Get('stats')
  stats(@Query(new ZodPipe(DefectStatsQuerySchema, 'Invalid stats query')) query: { projectId?: string; days?: number }) {
    return this.defects.stats(query.projectId || undefined, query.days ?? 30);
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.defects.get(id);
  }

  @Post()
  create(@Body(new ZodPipe(DefectCreateInputSchema, 'Invalid defect')) body: DefectCreateInput) {
    return this.defects.create(body);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body(new ZodPipe(DefectUpdateInputSchema, 'Invalid defect update')) body: DefectUpdateInput) {
    return this.defects.update(id, body);
  }

  @Post(':id/status')
  changeStatus(@Param('id') id: string, @Body(new ZodPipe(DefectStatusChangeInputSchema, 'Invalid defect status change')) body: DefectStatusChangeInput) {
    return this.defects.changeStatus(id, body);
  }

  @Post(':id/comments')
  addComment(@Param('id') id: string, @Body(new ZodPipe(DefectCommentInputSchema, 'Invalid comment')) body: DefectCommentInput) {
    return this.defects.addComment(id, body);
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.defects.remove(id, parseConfirmFlag(confirm));
  }
}
