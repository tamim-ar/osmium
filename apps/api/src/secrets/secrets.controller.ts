import { Body, Controller, Delete, Get, Param, Put } from '@nestjs/common';
import { z } from 'zod';
import { ZodPipe } from '../common/zod.pipe';
import { SecretStoreService } from './secret-store.service';

const SecretValueSchema = z.object({ value: z.string().min(1).max(65536) });

@Controller('secrets')
export class SecretsController {
  constructor(private readonly secrets: SecretStoreService) {}

  /** Lists secret names and metadata. Values are never returned. */
  @Get()
  async list() {
    return this.secrets.list();
  }

  @Put(':name')
  async set(@Param('name') name: string, @Body(new ZodPipe(SecretValueSchema)) body: { value: string }) {
    await this.secrets.set(name, body.value);
    return { ok: true, name };
  }

  @Delete(':name')
  async remove(@Param('name') name: string) {
    const deleted = await this.secrets.delete(name);
    return { ok: true, name, deleted };
  }
}
