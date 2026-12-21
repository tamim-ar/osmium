import { Controller, Delete, Get, Param, Post, Query } from '@nestjs/common';
import { ActivityService, NotificationsService } from './activity.module';
import { parseConfirmFlag } from '../common/zod';
import { AppError } from '@osmium/shared';

function toInt(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

@Controller('activity')
export class ActivityController {
  constructor(private readonly activity: ActivityService) {}

  @Get()
  async list(@Query('limit') limit?: string, @Query('projectId') projectId?: string, @Query('entityType') entityType?: string) {
    return this.activity.list({ limit: toInt(limit, 100, 1, 500), projectId: projectId || undefined, entityType: entityType || undefined });
  }
}

@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  async list(@Query('unreadOnly') unreadOnly?: string, @Query('limit') limit?: string, @Query('type') type?: string) {
    const items = await this.notifications.list({
      unreadOnly: unreadOnly === 'true' || unreadOnly === '1',
      limit: toInt(limit, 50, 1, 500),
      type: type || undefined,
    });
    return { items, unread: await this.notifications.unreadCount() };
  }

  @Post('read-all')
  readAll() {
    return this.notifications.markAllRead();
  }

  @Post('clear')
  async clear(@Query('confirm') confirm?: string, @Query('readOnly') readOnly?: string) {
    if (!parseConfirmFlag(confirm)) {
      throw new AppError('Clearing notifications requires explicit confirmation (confirm=true).', { code: 'CONFIRMATION_REQUIRED', status: 409 });
    }
    return this.notifications.clear(readOnly === 'true' || readOnly === '1');
  }

  @Post(':id/read')
  async markRead(@Param('id') id: string) {
    return this.notifications.markRead(id);
  }

  @Delete(':id')
  async remove(@Param('id') id: string) {
    const deleted = await this.notifications.remove(id);
    if (!deleted) throw AppError.notFound('Notification', id);
    return { deleted: true, id };
  }
}
