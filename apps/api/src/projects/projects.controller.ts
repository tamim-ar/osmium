import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import {
  ProjectCreateInputSchema,
  ProjectListQuerySchema,
  ProjectUpdateInputSchema,
  type ProjectCreateInput,
  type ProjectListQuery,
  type ProjectUpdateInput,
} from '@osmium/types';
import { ZodPipe } from '../common/zod.pipe';
import { parseConfirmFlag } from '../common/zod';
import { ProjectsService } from './projects.service';

@Controller('projects')
export class ProjectsController {
  constructor(private readonly projects: ProjectsService) {}

  @Get()
  list(@Query(new ZodPipe(ProjectListQuerySchema, 'Invalid project filters')) query: ProjectListQuery) {
    return this.projects.list(query);
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.projects.get(id);
  }

  @Post()
  create(@Body(new ZodPipe(ProjectCreateInputSchema, 'Invalid project')) body: ProjectCreateInput) {
    return this.projects.create(body);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body(new ZodPipe(ProjectUpdateInputSchema, 'Invalid project update')) body: ProjectUpdateInput) {
    return this.projects.update(id, body);
  }

  @Get(':id/delete-impact')
  deleteImpact(@Param('id') id: string) {
    return this.projects.deleteImpact(id);
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.projects.remove(id, parseConfirmFlag(confirm));
  }
}
