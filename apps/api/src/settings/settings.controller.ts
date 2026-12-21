import { Body, Controller, Get, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { SettingsUpdateInputSchema, type SettingsUpdateInput } from '@osmium/types';
import { ZodPipe } from '../common/zod.pipe';
import { parseConfirmFlag } from '../common/zod';
import { SettingsService } from './settings.service';

const ResetSchema = z.object({ confirm: z.boolean().optional() });
const FactoryResetSchema = z.object({ confirmationText: z.string() });

@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  get() {
    return this.settings.getPublic();
  }

  @Patch()
  update(@Body(new ZodPipe(SettingsUpdateInputSchema, 'Invalid settings update')) body: SettingsUpdateInput) {
    return this.settings.update(body);
  }

  @Post('reset')
  reset(@Query('confirm') confirmQuery: string | undefined, @Body(new ZodPipe(ResetSchema)) body: { confirm?: boolean }) {
    return this.settings.reset(body.confirm === true || parseConfirmFlag(confirmQuery));
  }

  @Post('factory-reset')
  factoryReset(@Body(new ZodPipe(FactoryResetSchema, 'Invalid factory reset confirmation')) body: { confirmationText: string }) {
    return this.settings.factoryReset(body.confirmationText);
  }
}
