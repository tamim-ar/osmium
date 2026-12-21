import { Global, Injectable, Module } from '@nestjs/common';
import { AppError, newId, nowIso } from '@nexora/shared';
import type {
  Activity,
  Notification,
  NotificationSeverity,
  NotificationType,
  Project,
} from '@nexora/types';
import { DatabaseService } from '../database/database.module';
import { byNewest, byOldest } from '../common/helpers';

export interface RecordActivityInput {
  type: string;
  entityType: string;
  entityId: string;
  projectId?: string | null;
  actor?: string;
  summary: string;
  metadata?: Record<string, unknown>;
}

@Injectable()
export class ActivityService {
  constructor(private readonly database: DatabaseService) {}

  /** Append an audit entry. Never throws into the caller's critical path. */
  async record(input: RecordActivityInput): Promise<Activity | null> {
    try {
      const entry: Activity = {
        id: newId('act'),
        type: input.type,
        entityType: input.entityType,
        entityId: input.entityId,
        projectId: input.projectId ?? null,
        actor: input.actor ?? 'local-user',
        summary: input.summary.slice(0, 500),
        metadata: input.metadata ?? {},
        createdAt: nowIso(),
      };
      const collection = this.database.collection<Activity>('activity');
      await collection.insert(entry);
      await this.trim();
      return entry;
    } catch {
      return null;
    }
  }

  private async trim(): Promise<void> {
    let retention = 2000;
    try {
      const settings = await this.database.document<{ security: { auditRetention: number } }>('settings').get();
      retention = settings.security.auditRetention;
    } catch {
      retention = 2000;
    }
    const all = await this.database.collection<Activity>('activity').list();
    if (all.length <= retention + 25) return;
    const sorted = [...all].sort(byOldest((entry) => entry.createdAt));
    const excess = new Set(sorted.slice(0, all.length - retention).map((entry) => entry.id));
    await this.database.collection<Activity>('activity').removeWhere((entry) => excess.has(entry.id));
  }

  async list(options: { limit?: number; projectId?: string; entityType?: string } = {}): Promise<Activity[]> {
    let items = await this.database.collection<Activity>('activity').list();
    if (options.projectId) items = items.filter((entry) => entry.projectId === options.projectId);
    if (options.entityType) items = items.filter((entry) => entry.entityType === options.entityType);
    return items.sort(byNewest((entry) => entry.createdAt)).slice(0, options.limit ?? 100);
  }
}

export interface CreateNotificationInput {
  type: NotificationType;
  severity: NotificationSeverity;
  title: string;
  message?: string;
  link?: string | null;
  metadata?: Record<string, unknown>;
}

const MAX_NOTIFICATIONS = 500;

@Injectable()
export class NotificationsService {
  constructor(private readonly database: DatabaseService) {}

  async create(input: CreateNotificationInput): Promise<Notification> {
    const notification: Notification = {
      id: newId('ntf'),
      type: input.type,
      severity: input.severity,
      title: input.title.slice(0, 200),
      message: (input.message ?? '').slice(0, 2000),
      link: input.link ?? null,
      read: false,
      metadata: input.metadata ?? {},
      createdAt: nowIso(),
    };
    const collection = this.database.collection<Notification>('notifications');
    await collection.insert(notification);
    const all = await collection.list();
    if (all.length > MAX_NOTIFICATIONS) {
      const sorted = [...all].sort(byOldest((item) => item.createdAt));
      const excess = new Set(sorted.slice(0, all.length - MAX_NOTIFICATIONS).map((item) => item.id));
      await collection.removeWhere((item) => excess.has(item.id));
    }
    return notification;
  }

  async list(options: { unreadOnly?: boolean; limit?: number; type?: string } = {}): Promise<Notification[]> {
    let items = await this.database.collection<Notification>('notifications').list();
    if (options.unreadOnly) items = items.filter((item) => !item.read);
    if (options.type) items = items.filter((item) => item.type === options.type);
    return items.sort(byNewest((item) => item.createdAt)).slice(0, options.limit ?? 100);
  }

  async unreadCount(): Promise<number> {
    return this.database.collection<Notification>('notifications').count((item) => !item.read);
  }

  async markRead(id: string): Promise<Notification> {
    const collection = this.database.collection<Notification>('notifications');
    const existing = await collection.get(id);
    if (!existing) throw AppError.notFound('Notification', id);
    if (existing.read) return existing;
    return collection.update(id, { read: true });
  }

  async markAllRead(): Promise<{ updated: number }> {
    return this.database.transaction(['notifications'], (tx) => {
      const col = tx.collection<Notification>('notifications');
      let updated = 0;
      for (const item of col.getAll()) {
        if (!item.read) {
          item.read = true;
          updated += 1;
        }
      }
      return { updated };
    });
  }

  async remove(id: string): Promise<boolean> {
    return this.database.collection<Notification>('notifications').remove(id);
  }

  async clear(readOnly: boolean): Promise<{ removed: number }> {
    return this.database.transaction(['notifications'], (tx) => {
      const col = tx.collection<Notification>('notifications');
      const all = col.getAll();
      const keep = readOnly ? all.filter((item) => !item.read) : [];
      const removed = all.length - keep.length;
      col.setAll(keep);
      return { removed };
    });
  }
}

/** Ensure activity entries reference existing projects (best-effort helper). */
export async function resolveProjectId(database: DatabaseService, projectId: string | null | undefined): Promise<string | null> {
  if (!projectId) return null;
  const project = await database.collection<Project>('projects').get(projectId);
  return project ? project.id : null;
}

@Global()
@Module({
  providers: [ActivityService, NotificationsService],
  exports: [ActivityService, NotificationsService],
})
export class ActivityModule {}
