import { Body, Controller, Get, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ZodPipe } from '../common/zod.pipe';
import {
  BackupCreateInputSchema,
  BackupRestoreInputSchema,
  DatabaseAdminService,
  ImportInputSchema,
  type BackupCreateInput,
  type BackupRestoreInput,
  type ImportInput,
} from './database-admin.service';

@Controller('database')
export class DatabaseAdminController {
  constructor(private readonly admin: DatabaseAdminService) {}

  @Get('status')
  status() {
    return this.admin.status();
  }

  @Get('integrity')
  integrity(@Query('collection') collection?: string) {
    return this.admin.integrity(collection || undefined);
  }

  @Get('backups')
  backups(@Query('collection') collection?: string) {
    return this.admin.backups(collection || undefined);
  }

  @Post('backups')
  createBackup(@Body(new ZodPipe(BackupCreateInputSchema, 'Invalid backup request')) body: BackupCreateInput) {
    return this.admin.createBackup(body ?? {});
  }

  @Post('backups/restore')
  restore(@Body(new ZodPipe(BackupRestoreInputSchema, 'Invalid restore request')) body: BackupRestoreInput) {
    return this.admin.restore(body);
  }

  @Get('export')
  async exportBundle(@Res() res: Response): Promise<void> {
    const bundle = await this.admin.exportBundle();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="osmium-backup-${stamp}.json"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.send(JSON.stringify(bundle, null, 2));
  }

  @Post('import')
  importBundle(@Body(new ZodPipe(ImportInputSchema, 'Invalid import request')) body: ImportInput) {
    return this.admin.importBundle(body);
  }
}
