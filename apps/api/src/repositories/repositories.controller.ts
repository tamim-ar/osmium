import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  CheckoutInputSchema,
  CloneAllInputSchema,
  CloneInputSchema,
  CommitInputSchema,
  CreateBranchInputSchema,
  DiscoverInputSchema,
  GitDiffQuerySchema,
  LocalMapInputSchema,
  PullAllInputSchema,
  RepositoryCreateInputSchema,
  RepositoryListQuerySchema,
  RepositoryUpdateInputSchema,
  SyncActionSchema,
  SyncExecuteInputSchema,
  type CheckoutInput,
  type CloneAllInput,
  type CloneInput,
  type CommitInput,
  type CreateBranchInput,
  type DiscoverInput,
  type GitDiffQuery,
  type LocalMapInput,
  type PullAllInput,
  type RepositoryCreateInput,
  type RepositoryListQuery,
  type RepositoryUpdateInput,
  type SyncAction,
  type SyncExecuteInput,
} from '@osmium/types';
import { ZodPipe } from '../common/zod.pipe';
import { parseConfirmFlag } from '../common/zod';
import { RepositoriesService } from './repositories.service';
import { SyncService } from './sync.service';

const SyncActionParamSchema = z.object({ action: SyncActionSchema });
const SyncBodySchema = SyncExecuteInputSchema.default({});
const PullAllBodySchema = PullAllInputSchema.default({});
const CloneBodySchema = CloneInputSchema.default({});
const CloneAllBodySchema = CloneAllInputSchema.default({});

@Controller('repositories')
export class RepositoriesController {
  constructor(
    private readonly repositories: RepositoriesService,
    private readonly sync: SyncService,
  ) {}

  @Get()
  list(@Query(new ZodPipe(RepositoryListQuerySchema, 'Invalid repository filters')) query: RepositoryListQuery) {
    return this.repositories.list(query);
  }

  @Post()
  create(@Body(new ZodPipe(RepositoryCreateInputSchema, 'Invalid repository')) body: RepositoryCreateInput) {
    return this.repositories.create(body);
  }

  @Post('discover')
  discover(@Body(new ZodPipe(DiscoverInputSchema, 'Invalid discovery request')) body: DiscoverInput) {
    return this.repositories.discover(body);
  }

  @Post('clone-all')
  cloneAll(@Body(new ZodPipe(CloneAllBodySchema, 'Invalid clone-all request')) body: CloneAllInput) {
    return this.repositories.cloneAll(body ?? {});
  }

  @Get('sync/history')
  syncHistory(@Query('repositoryId') repositoryId?: string, @Query('limit') limit?: string) {
    const parsed = limit ? Number.parseInt(limit, 10) : NaN;
    return this.sync.history(repositoryId || undefined, Number.isFinite(parsed) ? parsed : 50);
  }

  @Post('sync/pull-all')
  pullAll(@Body(new ZodPipe(PullAllBodySchema, 'Invalid pull-all request')) body: PullAllInput) {
    return this.sync.pullAll(body ?? {});
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.repositories.get(id);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body(new ZodPipe(RepositoryUpdateInputSchema, 'Invalid repository update')) body: RepositoryUpdateInput) {
    return this.repositories.update(id, body);
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.repositories.remove(id, parseConfirmFlag(confirm));
  }

  /* --------------------------------- mapping -------------------------------- */

  @Post(':id/map')
  mapLocal(@Param('id') id: string, @Body(new ZodPipe(LocalMapInputSchema, 'Invalid local mapping')) body: LocalMapInput) {
    return this.repositories.mapLocal(id, body);
  }

  @Delete(':id/map')
  unmapLocal(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.repositories.unmapLocal(id, parseConfirmFlag(confirm));
  }

  @Post(':id/refresh')
  refresh(@Param('id') id: string) {
    return this.repositories.refreshLocal(id);
  }

  @Post(':id/clone')
  clone(@Param('id') id: string, @Body(new ZodPipe(CloneBodySchema, 'Invalid clone request')) body: CloneInput) {
    return this.repositories.cloneRepository(id, body ?? {});
  }

  @Post(':id/open-vscode')
  openInVsCode(@Param('id') id: string) {
    return this.repositories.openInVsCode(id);
  }

  /* ----------------------------------- git ---------------------------------- */

  @Get(':id/git/status')
  async gitStatus(@Param('id') id: string) {
    const status = await this.repositories.status(id);
    return { status };
  }

  @Get(':id/git/branches')
  gitBranches(@Param('id') id: string) {
    return this.repositories.branches(id);
  }

  @Get(':id/git/commits')
  gitCommits(@Param('id') id: string, @Query('limit') limit?: string) {
    const parsed = limit ? Number.parseInt(limit, 10) : NaN;
    return this.repositories.commits(id, Number.isFinite(parsed) ? parsed : 20);
  }

  @Get(':id/git/remotes')
  gitRemotes(@Param('id') id: string) {
    return this.repositories.remotes(id);
  }

  @Get(':id/git/diff')
  gitDiff(@Param('id') id: string, @Query(new ZodPipe(GitDiffQuerySchema, 'Invalid diff query')) query: GitDiffQuery) {
    return this.repositories.diff(id, query);
  }

  @Post(':id/git/branches')
  gitCreateBranch(@Param('id') id: string, @Body(new ZodPipe(CreateBranchInputSchema, 'Invalid branch')) body: CreateBranchInput) {
    return this.repositories.createBranch(id, body);
  }

  @Post(':id/git/checkout')
  gitCheckout(@Param('id') id: string, @Body(new ZodPipe(CheckoutInputSchema, 'Invalid checkout request')) body: CheckoutInput) {
    return this.repositories.checkout(id, body);
  }

  @Post(':id/git/commit')
  gitCommit(@Param('id') id: string, @Body(new ZodPipe(CommitInputSchema, 'Invalid commit')) body: CommitInput) {
    return this.repositories.commit(id, body);
  }

  /* ---------------------------------- sync ---------------------------------- */

  @Get(':id/sync')
  assess(@Param('id') id: string) {
    return this.sync.assess(id);
  }

  @Post(':id/sync/:action')
  execute(
    @Param(new ZodPipe(SyncActionParamSchema, 'Unknown sync action')) params: { action: SyncAction },
    @Param('id') id: string,
    @Body(new ZodPipe(SyncBodySchema, 'Invalid sync request')) body: SyncExecuteInput,
  ) {
    return this.sync.execute(id, params.action, body ?? {});
  }
}
