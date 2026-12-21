import { Body, Controller, Delete, Get, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { GithubPatConnectInputSchema, type GithubPatConnectInput } from '@nexora/types';
import { ZodPipe } from '../common/zod.pipe';
import { parseConfirmFlag } from '../common/zod';
import { GithubService } from './github.service';
import { AppError } from '@nexora/shared';
import { ActivityService } from '../activity/activity.module';

const ConfirmSchema = z.object({ confirm: z.boolean().optional() }).optional();

@Controller('integrations/github')
export class GithubController {
  constructor(
    private readonly github: GithubService,
    private readonly activity: ActivityService,
  ) {}

  @Get('status')
  status() {
    return this.github.getStatus();
  }

  @Post('pat')
  connectPat(@Body(new ZodPipe(GithubPatConnectInputSchema, 'Invalid GitHub token')) body: GithubPatConnectInput) {
    return this.github.connectPat(body.token);
  }

  @Post('device/start')
  startDevice() {
    return this.github.startDeviceFlow();
  }

  @Post('device/poll')
  pollDevice() {
    return this.github.pollDeviceFlow();
  }

  @Post('device/cancel')
  cancelDevice() {
    return this.github.cancelDeviceFlow();
  }

  @Post('disconnect')
  async disconnect(@Query('confirm') confirmQuery: string | undefined, @Body(new ZodPipe(ConfirmSchema)) body?: { confirm?: boolean }) {
    if (!(body?.confirm === true || parseConfirmFlag(confirmQuery))) {
      throw new AppError('Disconnecting GitHub removes the stored access token and requires explicit confirmation (confirm=true).', {
        code: 'CONFIRMATION_REQUIRED',
        status: 409,
      });
    }
    return this.github.disconnect();
  }

  @Get('repos')
  listRepos(@Query('search') search?: string, @Query('page') page?: string, @Query('refresh') refresh?: string) {
    const parsedPage = page ? Number.parseInt(page, 10) : undefined;
    return this.github.listRepositories({
      search: search || undefined,
      page: parsedPage && Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : undefined,
      refresh: refresh === 'true' || refresh === '1',
    });
  }

  @Get('repos/:owner/:name/branches')
  branches(@Param('owner') owner: string, @Param('name') name: string) {
    return this.github.listBranches(owner, name);
  }

  @Get('repos/:owner/:name/commits')
  commits(@Param('owner') owner: string, @Param('name') name: string, @Query('limit') limit?: string) {
    return this.github.listCommits(owner, name, clampLimit(limit, 20));
  }

  @Get('repos/:owner/:name/pulls')
  pulls(@Param('owner') owner: string, @Param('name') name: string, @Query('state') state?: string, @Query('limit') limit?: string) {
    const normalized = state === 'closed' || state === 'all' ? state : 'open';
    return this.github.listPulls(owner, name, normalized, clampLimit(limit, 20));
  }

  @Get('repos/:owner/:name/issues')
  issues(@Param('owner') owner: string, @Param('name') name: string, @Query('limit') limit?: string) {
    return this.github.listIssues(owner, name, clampLimit(limit, 20));
  }

  @Get('repos/:owner/:name/contributors')
  contributors(@Param('owner') owner: string, @Param('name') name: string, @Query('limit') limit?: string) {
    return this.github.listContributors(owner, name, clampLimit(limit, 10));
  }
}

function clampLimit(value: string | undefined, fallback: number): number {
  const parsed = value ? Number.parseInt(value, 10) : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(100, Math.max(1, parsed));
}
