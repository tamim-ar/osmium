import { z } from 'zod';

/* ----------------------------- primitive helpers ---------------------------- */

export const IdSchema = z.string().min(1).max(160);
export const IsoTimestampSchema = z.string().min(1).max(64);

/** Http(s) URL validation that rejects other protocols (javascript:, file:, …). */
export const HttpUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'Must be a valid http(s) URL');

export const TagsSchema = z.array(z.string().trim().min(1).max(48)).max(30);
export const PrioritySchema = z.enum(['critical', 'high', 'medium', 'low']);
export const SeveritySchema = z.enum(['blocker', 'critical', 'major', 'minor', 'trivial']);
export const ActorSchema = z.string().trim().min(1).max(80);
export const PaginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});
export const BooleanQuerySchema = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((value) => value === true || value === 'true' || value === '1');

/* -------------------------------- attachments ------------------------------- */

export const AttachmentKindSchema = z.enum(['screenshot', 'video', 'log', 'report', 'file', 'document']);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

/** Reference embedded in QA/defect/job records. Binary content lives under `<dataDir>/attachments`. */
export const AttachmentRefSchema = z.object({
  id: IdSchema,
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(160),
  size: z.number().int().nonnegative(),
  kind: AttachmentKindSchema,
  uploadedAt: IsoTimestampSchema,
});
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;

export const AttachmentMetaSchema = AttachmentRefSchema.extend({
  storedName: z.string().min(1),
  sha256: z.string().min(1),
  createdAt: IsoTimestampSchema,
});
export type AttachmentMeta = z.infer<typeof AttachmentMetaSchema>;

export const AttachmentUploadInputSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(160).default('application/octet-stream'),
  kind: AttachmentKindSchema.default('file'),
  /** Base64 (optionally as a data URL) content. Maximum decoded size: 10 MB. */
  dataBase64: z.string().min(1),
});
export type AttachmentUploadInput = z.infer<typeof AttachmentUploadInputSchema>;

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/* --------------------------------- envelopes -------------------------------- */

export const ApiErrorSchema = z.object({
  statusCode: z.number().int(),
  code: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
  path: z.string().optional(),
  timestamp: z.string().optional(),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const DeleteResultSchema = z.object({ deleted: z.boolean(), id: z.string() });
export type DeleteResult = z.infer<typeof DeleteResultSchema>;

export const OkResultSchema = z.object({ ok: z.boolean(), message: z.string().optional() });
export type OkResult = z.infer<typeof OkResultSchema>;

/* ----------------------------------- ids ----------------------------------- */

export const codePrefixes = {
  requirement: 'REQ',
  testPlan: 'TP',
  testSuite: 'TS',
  testCase: 'TC',
  testRun: 'TR',
  defect: 'BUG',
} as const;
export type CodePrefix = (typeof codePrefixes)[keyof typeof codePrefixes];

export const CountersSchema = z.record(z.string(), z.number().int().nonnegative());
export type Counters = z.infer<typeof CountersSchema>;
