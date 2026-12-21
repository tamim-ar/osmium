import { z } from 'zod';
import { IdSchema, IsoTimestampSchema } from './common';

export const AiTaskSchema = z.enum([
  'chat',
  'explain',
  'review',
  'commit-summary',
  'pr-summary',
  'test-scenarios',
  'test-cases',
  'playwright-script',
  'api-test',
  'error-analysis',
  'log-analysis',
  'defect-repro',
  'workspace-summary',
  'qa-report',
]);
export type AiTask = z.infer<typeof AiTaskSchema>;

export const AI_TASK_LABELS: Record<AiTask, string> = {
  chat: 'General chat',
  explain: 'Explain code',
  review: 'Code review',
  'commit-summary': 'Commit summary',
  'pr-summary': 'Pull request summary',
  'test-scenarios': 'Test scenarios',
  'test-cases': 'Test cases',
  'playwright-script': 'Playwright script',
  'api-test': 'API test',
  'error-analysis': 'Error analysis',
  'log-analysis': 'Log analysis',
  'defect-repro': 'Defect reproduction',
  'workspace-summary': 'Workspace summary',
  'qa-report': 'QA report explanation',
};

export const AiFileContextSchema = z.object({
  path: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  redacted: z.boolean(),
  redactionCount: z.number().int().nonnegative().default(0),
  truncated: z.boolean().default(false),
});
export type AiFileContext = z.infer<typeof AiFileContextSchema>;

export const AiContextInfoSchema = z.object({
  projectId: IdSchema.nullable().default(null),
  repositoryId: IdSchema.nullable().default(null),
  files: z.array(AiFileContextSchema).default([]),
  excluded: z.array(z.string()).default([]),
  totalBytes: z.number().int().nonnegative().default(0),
  redactionCount: z.number().int().nonnegative().default(0),
});
export type AiContextInfo = z.infer<typeof AiContextInfoSchema>;

export const AiMessageSchema = z.object({
  id: IdSchema,
  role: z.enum(['user', 'assistant', 'system']),
  content: z.string(),
  task: AiTaskSchema.nullable().default(null),
  model: z.string().nullable().default(null),
  createdAt: IsoTimestampSchema,
  context: AiContextInfoSchema.nullable().default(null),
  error: z.string().nullable().default(null),
  aborted: z.boolean().default(false),
});
export type AiMessage = z.infer<typeof AiMessageSchema>;

export const ConversationContextSchema = z.object({
  projectId: IdSchema.nullable().default(null),
  repositoryId: IdSchema.nullable().default(null),
  /** Explicit file selection (repository-relative paths) shared with the AI on the next request. */
  files: z.array(z.string()).max(50).default([]),
});
export type ConversationContext = z.infer<typeof ConversationContextSchema>;

export const ConversationSchema = z.object({
  id: IdSchema,
  title: z.string().max(160).default('New conversation'),
  provider: z.literal('groq'),
  model: z.string().max(120),
  task: AiTaskSchema.default('chat'),
  messages: z.array(AiMessageSchema).max(500).default([]),
  context: ConversationContextSchema.default({ projectId: null, repositoryId: null, files: [] }),
  archived: z.boolean().default(false),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type Conversation = z.infer<typeof ConversationSchema>;

export const ConversationCreateInputSchema = z.object({
  title: z.string().trim().max(160).optional(),
  model: z.string().trim().max(120).optional(),
  task: AiTaskSchema.optional(),
  context: ConversationContextSchema.partial().optional(),
});
export type ConversationCreateInput = z.infer<typeof ConversationCreateInputSchema>;

export const ConversationUpdateInputSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  archived: z.boolean().optional(),
  model: z.string().trim().max(120).optional(),
  task: AiTaskSchema.optional(),
  context: ConversationContextSchema.partial().optional(),
});
export type ConversationUpdateInput = z.infer<typeof ConversationUpdateInputSchema>;

export const AiChatInputSchema = z.object({
  conversationId: IdSchema.optional(),
  message: z.string().trim().min(1).max(30000),
  task: AiTaskSchema.default('chat'),
  model: z.string().trim().max(120).optional(),
  context: ConversationContextSchema.partial().optional(),
});
export type AiChatInput = z.infer<typeof AiChatInputSchema>;

export const AiStatusSchema = z.object({
  provider: z.literal('groq'),
  configured: z.boolean(),
  source: z.enum(['secret-store', 'environment', 'none']),
  defaultModel: z.string(),
  models: z.array(z.string()),
  baseUrl: z.string(),
  secretStoreBackend: z.string().nullable().default(null),
});
export type AiStatus = z.infer<typeof AiStatusSchema>;

/** Events emitted by the SSE chat endpoint. */
export type AiStreamEvent =
  | {
      type: 'meta';
      conversationId: string;
      userMessageId: string;
      assistantMessageId: string;
      model: string;
      task: AiTask;
      context: AiContextInfo;
    }
  | { type: 'delta'; content: string }
  | { type: 'done'; messageId: string; finishReason: string | null; usage: { promptTokens?: number; completionTokens?: number; totalTokens?: number } | null; aborted?: boolean }
  | { type: 'error'; code: string; message: string };

export const OSM_MODEL_ID = 'osm-1.0';

export const OsmMemorySourceSchema = z.enum(['taught', 'feedback', 'system']);
export type OsmMemorySource = z.infer<typeof OsmMemorySourceSchema>;

export const OsmMemoryEntrySchema = z.object({
  id: IdSchema,
  question: z.string().trim().min(1).max(2000),
  answer: z.string().trim().min(1).max(12000),
  keywords: z.array(z.string()).max(60).default([]),
  source: OsmMemorySourceSchema.default('taught'),
  helpfulCount: z.number().int().nonnegative().default(0),
  unhelpfulCount: z.number().int().nonnegative().default(0),
  useCount: z.number().int().nonnegative().default(0),
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
});
export type OsmMemoryEntry = z.infer<typeof OsmMemoryEntrySchema>;

export const OsmMemoryCreateInputSchema = z.object({
  question: z.string().trim().min(2).max(2000),
  answer: z.string().trim().min(2).max(12000),
});
export type OsmMemoryCreateInput = z.infer<typeof OsmMemoryCreateInputSchema>;

export const OsmFeedbackInputSchema = z.object({
  rating: z.enum(['helpful', 'unhelpful']),
  question: z.string().trim().max(2000).optional(),
  answer: z.string().trim().max(12000).optional(),
});
export type OsmFeedbackInput = z.infer<typeof OsmFeedbackInputSchema>;

export const EMBEDDED_MODEL_FALLBACKS = [OSM_MODEL_ID, 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'];
