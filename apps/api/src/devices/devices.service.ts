import { Injectable } from '@nestjs/common';
import crypto from 'node:crypto';
import {
  DeviceApproveInputSchema,
  DeviceClaimInputSchema,
  DeviceHeartbeatInputSchema,
  DeviceRegisterInputSchema,
  DeviceRenameInputSchema,
  type Device,
  type DeviceApproveInput,
  type DeviceClaimInput,
  type DeviceClaimResult,
  type DeviceHeartbeatInput,
  type DevicePublic,
  type DeviceRegisterInput,
  type DeviceRegistrationResult,
  type DeviceRenameInput,
} from '@osmium/types';
import { AppError, ErrorCodes, newId, nowIso } from '@osmium/shared';
import { sha256Hex } from '@osmium/json-database';
import { DatabaseService } from '../database/database.module';
import { SettingsService } from '../settings/settings.service';
import { ActivityService } from '../activity/activity.module';
import { parseOrThrow, requireConfirm } from '../common/zod';
import { byNewest } from '../common/helpers';

export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
export const MAX_PAIRING_ATTEMPTS = 10;

function toPublic(device: Device): DevicePublic {
  const { pairingCodeHash: _a, claimSecretHash: _b, tokenHash: _c, pairingCodeAttempts: _d, ...rest } = device;
  return rest;
}

function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Device pairing using short-lived 6-digit codes.
 *
 * Flow:
 *  1. The desktop registers → receives `deviceId`, one-time `claimSecret` and a `pairingCode`
 *     shown to the user (only hashes are persisted).
 *  2. The user approves the code in the web UI (POST /devices/approve).
 *  3. The desktop claims the pairing with its `claimSecret` and receives its device token once.
 *  4. The desktop sends heartbeats with the token. Tokens can be revoked at any time.
 */
@Injectable()
export class DevicesService {
  constructor(
    private readonly database: DatabaseService,
    private readonly settings: SettingsService,
    private readonly activity: ActivityService,
  ) {}

  private async salt(): Promise<string> {
    return this.settings.pairingSalt();
  }

  private async hashCode(deviceId: string, code: string): Promise<string> {
    return sha256Hex(`${await this.salt()}|pairing|${deviceId}|${code}`);
  }

  private async hashClaimSecret(deviceId: string, secret: string): Promise<string> {
    return sha256Hex(`${await this.salt()}|claim|${deviceId}|${secret}`);
  }

  private hashToken(token: string): string {
    return sha256Hex(`device-token|${token}`);
  }

  async list(): Promise<DevicePublic[]> {
    const devices = await this.database.collection<Device>('devices').list();
    return devices.sort(byNewest((device) => device.createdAt)).map(toPublic);
  }

  async getPublic(id: string): Promise<DevicePublic> {
    const device = await this.database.collection<Device>('devices').get(id);
    if (!device) throw AppError.notFound('Device', id);
    return toPublic(device);
  }

  /** Step 1: register a pending device and return the pairing code once. */
  async register(input: DeviceRegisterInput): Promise<DeviceRegistrationResult> {
    const parsed = parseOrThrow(DeviceRegisterInputSchema, input, 'Invalid device registration');
    const id = newId('dev');
    const claimSecret = crypto.randomBytes(32).toString('hex');
    const pairingCode = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const now = Date.now();
    const expiresAt = new Date(now + PAIRING_CODE_TTL_MS).toISOString();
    const device: Device = {
      id,
      name: parsed.name,
      platform: parsed.platform,
      hostname: parsed.hostname,
      kind: parsed.kind,
      appVersion: parsed.appVersion ?? null,
      status: 'pending',
      pairingCodeHash: await this.hashCode(id, pairingCode),
      pairingCodeExpiresAt: expiresAt,
      pairingCodeAttempts: 0,
      claimSecretHash: await this.hashClaimSecret(id, claimSecret),
      tokenHash: null,
      createdAt: nowIso(),
      pairedAt: null,
      lastSeenAt: null,
      revokedAt: null,
    };
    await this.database.collection<Device>('devices').insert(device);
    await this.activity.record({
      type: 'device.registered',
      entityType: 'device',
      entityId: id,
      summary: `Device '${device.name}' (${device.platform}) requested pairing`,
    });
    return { deviceId: id, claimSecret, pairingCode, pairingCodeExpiresAt: expiresAt, expiresInSeconds: Math.floor(PAIRING_CODE_TTL_MS / 1000) };
  }

  /** Step 2: approve a pending pairing code from the web UI. */
  async approve(input: DeviceApproveInput): Promise<DevicePublic> {
    const parsed = parseOrThrow(DeviceApproveInputSchema, input, 'Invalid pairing code');
    const salt = await this.salt();
    const now = Date.now();
    const devices = await this.database.collection<Device>('devices').list();
    const pending = devices.filter((device) => device.status === 'pending');
    let expiredMatch = false;
    const attempts = new Map<string, number>();
    for (const device of pending) {
      const expected = device.pairingCodeHash ? sha256Hex(`${salt}|pairing|${device.id}|${parsed.code}`) : null;
      const matches = expected !== null && device.pairingCodeHash !== null && safeEqualHex(expected, device.pairingCodeHash);
      if (!matches) continue;
      const expiresAt = device.pairingCodeExpiresAt ? Date.parse(device.pairingCodeExpiresAt) : 0;
      if (expiresAt <= now) {
        expiredMatch = true;
        continue;
      }
      if (device.pairingCodeAttempts >= MAX_PAIRING_ATTEMPTS) continue;
      return this.database.transaction(['devices'], (tx) => {
        const col = tx.collection<Device>('devices');
        const current = col.get(device.id);
        if (!current || current.status !== 'pending') throw AppError.conflict('This device is no longer waiting for pairing.', ErrorCodes.CONFLICT);
        current.status = 'paired';
        current.pairedAt = nowIso();
        current.pairingCodeHash = null;
        current.pairingCodeExpiresAt = null;
        current.pairingCodeAttempts = 0;
        return toPublic(current);
      }).then(async (approved) => {
        await this.activity.record({
          type: 'device.paired',
          entityType: 'device',
          entityId: approved.id,
          summary: `Approved pairing for device '${approved.name}'`,
        });
        return approved;
      });
    }
    if (expiredMatch) {
      throw new AppError('The pairing code has expired. Restart pairing on the device to get a new code.', { code: ErrorCodes.PAIRING_CODE_EXPIRED, status: 410 });
    }
    // Failed attempt: count it against all active pending devices and invalidate codes that exceed the limit.
    const activePending = pending.filter((device) => (device.pairingCodeExpiresAt ? Date.parse(device.pairingCodeExpiresAt) : 0) > now);
    if (activePending.length > 0) {
      await this.database.transaction(['devices'], (tx) => {
        const col = tx.collection<Device>('devices');
        for (const device of activePending) {
          const current = col.get(device.id);
          if (!current || current.status !== 'pending') continue;
          current.pairingCodeAttempts += 1;
          attempts.set(device.id, current.pairingCodeAttempts);
          if (current.pairingCodeAttempts >= MAX_PAIRING_ATTEMPTS) {
            // Invalidate the code; the device must register again.
            current.status = 'revoked';
            current.revokedAt = nowIso();
            current.pairingCodeHash = null;
            current.pairingCodeExpiresAt = null;
          }
        }
      });
    }
    throw new AppError('That pairing code is not valid. Check the code shown on the device and try again.', { code: ErrorCodes.PAIRING_CODE_INVALID, status: 400 });
  }

  /** Step 3: the device polls with its claim secret; receives its token exactly once. */
  async claim(input: DeviceClaimInput): Promise<DeviceClaimResult> {
    const parsed = parseOrThrow(DeviceClaimInputSchema, input, 'Invalid device claim');
    const device = await this.database.collection<Device>('devices').get(parsed.deviceId);
    if (!device) throw AppError.notFound('Device', parsed.deviceId);
    const salt = await this.salt();
    const expected = sha256Hex(`${salt}|claim|${device.id}|${parsed.claimSecret}`);
    if (!device.claimSecretHash || !safeEqualHex(expected, device.claimSecretHash)) {
      throw new AppError('The device claim secret is not valid (it may already have been used).', { code: ErrorCodes.UNAUTHORIZED, status: 401 });
    }
    if (device.status === 'pending') {
      const expiresAt = device.pairingCodeExpiresAt ? Date.parse(device.pairingCodeExpiresAt) : 0;
      if (expiresAt <= Date.now()) {
        throw new AppError('The pairing code has expired. Register the device again.', { code: ErrorCodes.PAIRING_CODE_EXPIRED, status: 410 });
      }
      return { status: 'pending', device: toPublic(device), token: null };
    }
    if (device.status === 'revoked') {
      return { status: 'revoked', device: toPublic(device), token: null };
    }
    // Paired: issue the token once and rotate the claim secret so it cannot be replayed.
    const token = `nxr_dev_${crypto.randomBytes(32).toString('hex')}`;
    const consumedSecret = crypto.randomBytes(32).toString('hex');
    const updated = await this.database.transaction(['devices'], (tx) => {
      const col = tx.collection<Device>('devices');
      const current = col.get(device.id);
      if (!current) throw AppError.notFound('Device', device.id);
      if (current.tokenHash) throw new AppError('The device token has already been issued. Register the device again to pair it.', { code: ErrorCodes.CONFLICT, status: 409 });
      current.tokenHash = this.hashToken(token);
      current.claimSecretHash = sha256Hex(`${salt}|claim|${current.id}|${consumedSecret}`);
      current.lastSeenAt = nowIso();
      return current;
    });
    await this.activity.record({ type: 'device.claimed', entityType: 'device', entityId: updated.id, summary: `Device '${updated.name}' completed pairing` });
    return { status: 'paired', device: toPublic(updated), token };
  }

  async heartbeat(input: DeviceHeartbeatInput): Promise<DevicePublic> {
    const parsed = parseOrThrow(DeviceHeartbeatInputSchema, input, 'Invalid device heartbeat');
    const updated = await this.database.transaction(['devices'], (tx) => {
      const col = tx.collection<Device>('devices');
      const device = col.get(parsed.deviceId);
      if (!device) throw AppError.notFound('Device', parsed.deviceId);
      if (device.status !== 'paired' || !device.tokenHash) {
        throw new AppError('This device is not paired or its access has been revoked.', { code: ErrorCodes.UNAUTHORIZED, status: 401 });
      }
      if (!safeEqualHex(this.hashToken(parsed.token), device.tokenHash)) {
        throw new AppError('Invalid device token.', { code: ErrorCodes.UNAUTHORIZED, status: 401 });
      }
      device.lastSeenAt = nowIso();
      if (parsed.appVersion) device.appVersion = parsed.appVersion;
      return { ...device };
    });
    return toPublic(updated);
  }

  /** Status lookup for the desktop poller using its claim secret (no token issued). */
  async claimStatus(input: DeviceClaimInput): Promise<DeviceClaimResult> {
    const parsed = parseOrThrow(DeviceClaimInputSchema, input, 'Invalid device claim');
    const device = await this.database.collection<Device>('devices').get(parsed.deviceId);
    if (!device) throw AppError.notFound('Device', parsed.deviceId);
    const salt = await this.salt();
    const expected = sha256Hex(`${salt}|claim|${device.id}|${parsed.claimSecret}`);
    if (!device.claimSecretHash || !safeEqualHex(expected, device.claimSecretHash)) {
      throw new AppError('The device claim secret is not valid.', { code: ErrorCodes.UNAUTHORIZED, status: 401 });
    }
    return { status: device.status, device: toPublic(device), token: null };
  }

  async rename(id: string, input: DeviceRenameInput): Promise<DevicePublic> {
    const parsed = parseOrThrow(DeviceRenameInputSchema, input, 'Invalid device name');
    const existing = await this.database.collection<Device>('devices').get(id);
    if (!existing) throw AppError.notFound('Device', id);
    const updated = await this.database.collection<Device>('devices').update(id, { name: parsed.name });
    await this.activity.record({ type: 'device.renamed', entityType: 'device', entityId: id, summary: `Renamed device to '${parsed.name}'` });
    return toPublic(updated);
  }

  async revoke(id: string, confirm: unknown): Promise<DevicePublic> {
    const existing = await this.database.collection<Device>('devices').get(id);
    if (!existing) throw AppError.notFound('Device', id);
    requireConfirm(confirm, 'Revoking a device signs it out permanently and requires explicit confirmation (confirm=true).');
    const rotated = crypto.randomBytes(32).toString('hex');
    const salt = await this.salt();
    const updated = await this.database.collection<Device>('devices').update(id, {
      status: 'revoked',
      revokedAt: nowIso(),
      tokenHash: null,
      pairingCodeHash: null,
      pairingCodeExpiresAt: null,
      claimSecretHash: sha256Hex(`${salt}|claim|${id}|${rotated}`),
    });
    await this.activity.record({ type: 'device.revoked', entityType: 'device', entityId: id, summary: `Revoked device '${existing.name}'` });
    return toPublic(updated);
  }

  async remove(id: string, confirm: unknown): Promise<{ deleted: boolean; id: string }> {
    const existing = await this.database.collection<Device>('devices').get(id);
    if (!existing) throw AppError.notFound('Device', id);
    requireConfirm(confirm, 'Deleting a device record requires explicit confirmation (confirm=true). Revoke paired devices first.');
    if (existing.status === 'paired') {
      throw AppError.conflict('Revoke the device before deleting its record.');
    }
    await this.database.collection<Device>('devices').remove(id);
    await this.activity.record({ type: 'device.deleted', entityType: 'device', entityId: id, summary: `Deleted device record '${existing.name}'` });
    return { deleted: true, id };
  }
}
