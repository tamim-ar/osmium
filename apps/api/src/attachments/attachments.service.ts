import path from 'node:path';
import fs from 'node:fs/promises';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  AttachmentUploadInputSchema,
  MAX_ATTACHMENT_BYTES,
  type AttachmentMeta,
  type AttachmentRef,
  type AttachmentUploadInput,
} from '@osmium/types';
import { AppError, ErrorCodes, newId, nowIso } from '@osmium/shared';
import { sha256Hex } from '@osmium/json-database';
import { DatabaseService } from '../database/database.module';
import { ActivityService } from '../activity/activity.module';
import { RUNTIME_CONFIG, type RuntimeConfig } from '../runtime/runtime.config';
import { parseOrThrow, requireConfirm } from '../common/zod';
import { byNewest, safeExtension, sanitizeFilename } from '../common/helpers';

export function toAttachmentRef(meta: AttachmentMeta): AttachmentRef {
  return {
    id: meta.id,
    filename: meta.filename,
    mimeType: meta.mimeType,
    size: meta.size,
    kind: meta.kind,
    uploadedAt: meta.uploadedAt,
  };
}

/** Decode a base64 payload (optionally a `data:<mime>;base64,` URL). Returns null when malformed. */
export function decodeBase64Payload(dataBase64: string): Buffer | null {
  const trimmed = dataBase64.trim();
  const commaIndex = trimmed.startsWith('data:') ? trimmed.indexOf(',') : -1;
  const payload = commaIndex >= 0 ? trimmed.slice(commaIndex + 1) : trimmed;
  const compact = payload.replace(/\s+/g, '');
  if (!compact || !/^[A-Za-z0-9+/_-]+=*$/.test(compact)) return null;
  const normalized = compact.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64');
}

@Injectable()
export class AttachmentsService {
  private readonly logger = new Logger('Attachments');

  constructor(
    private readonly database: DatabaseService,
    private readonly activity: ActivityService,
    @Inject(RUNTIME_CONFIG) private readonly runtime: RuntimeConfig,
  ) {}

  private dir(): string {
    return this.runtime.layout.attachments;
  }

  async list(): Promise<AttachmentMeta[]> {
    const items = await this.database.collection<AttachmentMeta>('attachments').list();
    return items.sort(byNewest((item) => item.createdAt));
  }

  async require(id: string): Promise<AttachmentMeta> {
    const meta = await this.database.collection<AttachmentMeta>('attachments').get(id);
    if (!meta) throw AppError.notFound('Attachment', id);
    return meta;
  }

  get(id: string): Promise<AttachmentMeta> {
    return this.require(id);
  }

  async filePathFor(meta: AttachmentMeta): Promise<string> {
    const safe = path.basename(meta.storedName);
    if (safe !== meta.storedName || safe.includes('..')) {
      throw AppError.validation('Attachment record has an unsafe stored name.');
    }
    return path.join(this.dir(), safe);
  }

  async upload(input: AttachmentUploadInput): Promise<AttachmentMeta> {
    const parsed = parseOrThrow(AttachmentUploadInputSchema, input, 'Invalid attachment upload');
    const buffer = decodeBase64Payload(parsed.dataBase64);
    if (!buffer) throw AppError.validation('The attachment content is not valid base64.');
    if (buffer.length === 0) throw AppError.validation('The attachment is empty.');
    if (buffer.length > MAX_ATTACHMENT_BYTES) {
      throw new AppError(`Attachments are limited to ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB.`, {
        code: ErrorCodes.VALIDATION_FAILED,
        status: 413,
      });
    }
    const filename = sanitizeFilename(parsed.filename, 'attachment');
    const ext = safeExtension(filename, '');
    const id = newId('att');
    const storedName = ext ? `${id}.${ext}` : id;
    await fs.mkdir(this.dir(), { recursive: true });
    await fs.writeFile(path.join(this.dir(), storedName), buffer);
    const now = nowIso();
    const meta: AttachmentMeta = {
      id,
      filename,
      mimeType: parsed.mimeType,
      size: buffer.length,
      kind: parsed.kind,
      uploadedAt: now,
      storedName,
      sha256: sha256Hex(buffer),
      createdAt: now,
    };
    try {
      await this.database.collection<AttachmentMeta>('attachments').insert(meta);
    } catch (error) {
      await fs.rm(path.join(this.dir(), storedName), { force: true }).catch(() => undefined);
      throw error;
    }
    await this.activity.record({
      type: 'attachment.uploaded',
      entityType: 'attachment',
      entityId: id,
      summary: `Uploaded attachment '${filename}' (${buffer.length} bytes)`,
      metadata: { kind: meta.kind, mimeType: meta.mimeType },
    });
    return meta;
  }

  async readFile(id: string): Promise<{ meta: AttachmentMeta; buffer: Buffer }> {
    const meta = await this.require(id);
    const filePath = await this.filePathFor(meta);
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(filePath);
    } catch {
      throw AppError.notFound('Attachment file', id);
    }
    return { meta, buffer };
  }

  async remove(id: string, confirm: unknown): Promise<{ deleted: boolean; id: string }> {
    const meta = await this.require(id);
    requireConfirm(confirm, `Deleting attachment '${meta.filename}' removes the stored file permanently. Pass confirm=true to proceed.`);
    await this.database.collection<AttachmentMeta>('attachments').remove(id);
    try {
      await fs.rm(path.join(this.dir(), meta.storedName), { force: true });
    } catch (error) {
      this.logger.warn(`Could not remove attachment file for ${id}: ${(error as Error).message}`);
    }
    await this.activity.record({
      type: 'attachment.deleted',
      entityType: 'attachment',
      entityId: id,
      summary: `Deleted attachment '${meta.filename}'`,
    });
    return { deleted: true, id };
  }
}
