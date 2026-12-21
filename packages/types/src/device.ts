import { z } from 'zod';
import { IdSchema, IsoTimestampSchema } from './common';

export const DeviceKindSchema = z.enum(['desktop', 'web', 'cli']);
export type DeviceKind = z.infer<typeof DeviceKindSchema>;

export const DeviceStatusSchema = z.enum(['pending', 'paired', 'revoked']);
export type DeviceStatus = z.infer<typeof DeviceStatusSchema>;

/** Stored device record. Hash fields never leave the API process. */
export const DeviceSchema = z.object({
  id: IdSchema,
  name: z.string().trim().min(1).max(100),
  platform: z.string().trim().min(1).max(60),
  hostname: z.string().trim().min(1).max(120),
  kind: DeviceKindSchema.default('desktop'),
  appVersion: z.string().max(40).nullable().default(null),
  status: DeviceStatusSchema.default('pending'),
  pairingCodeHash: z.string().nullable().default(null),
  pairingCodeExpiresAt: IsoTimestampSchema.nullable().default(null),
  pairingCodeAttempts: z.number().int().nonnegative().default(0),
  claimSecretHash: z.string().min(1),
  tokenHash: z.string().nullable().default(null),
  createdAt: IsoTimestampSchema,
  pairedAt: IsoTimestampSchema.nullable().default(null),
  lastSeenAt: IsoTimestampSchema.nullable().default(null),
  revokedAt: IsoTimestampSchema.nullable().default(null),
});
export type Device = z.infer<typeof DeviceSchema>;

/** Device representation returned by the API (no hashes or secrets). */
export const DevicePublicSchema = DeviceSchema.omit({
  pairingCodeHash: true,
  claimSecretHash: true,
  tokenHash: true,
  pairingCodeAttempts: true,
});
export type DevicePublic = z.infer<typeof DevicePublicSchema>;

export const DeviceRegisterInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  platform: z.string().trim().min(1).max(60),
  hostname: z.string().trim().min(1).max(120),
  kind: DeviceKindSchema.default('desktop'),
  appVersion: z.string().max(40).optional(),
});
export type DeviceRegisterInput = z.infer<typeof DeviceRegisterInputSchema>;

/** Returned once on registration. The desktop agent shows the pairing code to the user. */
export interface DeviceRegistrationResult {
  deviceId: string;
  claimSecret: string;
  pairingCode: string;
  pairingCodeExpiresAt: string;
  expiresInSeconds: number;
}

export const DeviceApproveInputSchema = z.object({
  code: z.string().trim().regex(/^\d{6}$/, 'Pairing code must be 6 digits'),
});
export type DeviceApproveInput = z.infer<typeof DeviceApproveInputSchema>;

export const DeviceClaimInputSchema = z.object({
  deviceId: IdSchema,
  claimSecret: z.string().min(16).max(256),
});
export type DeviceClaimInput = z.infer<typeof DeviceClaimInputSchema>;

export const DeviceHeartbeatInputSchema = z.object({
  deviceId: IdSchema,
  token: z.string().min(16).max(256),
  appVersion: z.string().max(40).optional(),
});
export type DeviceHeartbeatInput = z.infer<typeof DeviceHeartbeatInputSchema>;

export interface DeviceClaimResult {
  status: 'pending' | 'paired' | 'revoked';
  device: DevicePublic | null;
  token: string | null;
}

export const DeviceRenameInputSchema = z.object({ name: z.string().trim().min(1).max(100) });
export type DeviceRenameInput = z.infer<typeof DeviceRenameInputSchema>;
