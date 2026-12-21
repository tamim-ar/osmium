import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import {
  DeviceApproveInputSchema,
  DeviceClaimInputSchema,
  DeviceHeartbeatInputSchema,
  DeviceRegisterInputSchema,
  DeviceRenameInputSchema,
  type DeviceApproveInput,
  type DeviceClaimInput,
  type DeviceHeartbeatInput,
  type DeviceRegisterInput,
  type DeviceRenameInput,
} from '@osmium/types';
import { ZodPipe } from '../common/zod.pipe';
import { parseConfirmFlag } from '../common/zod';
import { RateLimit } from '../common/rate-limit.guard';
import { DevicesService } from './devices.service';

@Controller('devices')
export class DevicesController {
  constructor(private readonly devices: DevicesService) {}

  @Get()
  list() {
    return this.devices.list();
  }

  @Post('register')
  @RateLimit({ limit: 30, windowMs: 60_000 })
  register(@Body(new ZodPipe(DeviceRegisterInputSchema, 'Invalid device registration')) body: DeviceRegisterInput) {
    return this.devices.register(body);
  }

  @Post('approve')
  @RateLimit({ limit: 12, windowMs: 60_000 })
  approve(@Body(new ZodPipe(DeviceApproveInputSchema, 'Invalid pairing code')) body: DeviceApproveInput) {
    return this.devices.approve(body);
  }

  @Post('claim')
  @RateLimit({ limit: 120, windowMs: 60_000 })
  claim(@Body(new ZodPipe(DeviceClaimInputSchema, 'Invalid device claim')) body: DeviceClaimInput) {
    return this.devices.claim(body);
  }

  @Post('claim/status')
  @RateLimit({ limit: 120, windowMs: 60_000 })
  claimStatus(@Body(new ZodPipe(DeviceClaimInputSchema, 'Invalid device claim')) body: DeviceClaimInput) {
    return this.devices.claimStatus(body);
  }

  @Post('heartbeat')
  @RateLimit({ limit: 240, windowMs: 60_000 })
  heartbeat(@Body(new ZodPipe(DeviceHeartbeatInputSchema, 'Invalid device heartbeat')) body: DeviceHeartbeatInput) {
    return this.devices.heartbeat(body);
  }

  @Patch(':id')
  rename(@Param('id') id: string, @Body(new ZodPipe(DeviceRenameInputSchema, 'Invalid device name')) body: DeviceRenameInput) {
    return this.devices.rename(id, body);
  }

  @Post(':id/revoke')
  revoke(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.devices.revoke(id, parseConfirmFlag(confirm));
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Query('confirm') confirm?: string) {
    return this.devices.remove(id, parseConfirmFlag(confirm));
  }
}
