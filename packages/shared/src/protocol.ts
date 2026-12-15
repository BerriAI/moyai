import { z } from "zod"
import { HarnessEntrySchema } from "./catalog.js"

export const AttributionHeadersSchema = z.object({
  "x-moyai-user-id": z.string(),
  "x-moyai-team-id": z.string().optional(),
  "x-moyai-session-id": z.string(),
  "x-moyai-run-id": z.string(),
  "x-moyai-harness-id": z.string(),
  traceparent: z.string().optional(),
  tracestate: z.string().optional(),
})
export type AttributionHeaders = z.infer<typeof AttributionHeadersSchema>

export const ConversationMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
})
export type ConversationMessage = z.infer<typeof ConversationMessageSchema>

export const McpEndpointSchema = z.object({ url: z.string().url(), token: z.string().trim().min(1) })

export const SetupScriptsPayloadSchema = z.object({
  organization: z.string().default(""),
  personal: z.string().default(""),
})
export type SetupScriptsPayload = z.infer<typeof SetupScriptsPayloadSchema>

export const SessionControlAccessSchema = z.object({
  url: z.string().url().optional(),
  token: z.string().trim().min(1).optional(),
  turnSource: z.enum(["developer", "delegated"]).default("developer"),
})
export type SessionControlAccess = z.infer<typeof SessionControlAccessSchema>

export const ManagedJobSchema = z.object({
  name: z.string(),
  command: z.string(),
  cwd: z.string(),
  state: z.enum(["pending", "running", "stopped", "exited"]),
  pid: z.number().int().optional(),
  exitCode: z.number().int().optional(),
  restarts: z.number().int().default(0),
  keepAwake: z.boolean().default(false),
  log: z.string(),
})
export type ManagedJob = z.infer<typeof ManagedJobSchema>

export const RunnerTurnRequestSchema = z.object({
  sessionId: z.string(),
  runId: z.string(),
  writerEpoch: z.number().int().min(1),
  prompt: z.string().min(1),
  history: z.array(ConversationMessageSchema).default([]),
  harness: HarnessEntrySchema,
  modelId: z.string(),
  nativeSessionId: z.string().nullable().default(null),
  parentSessionId: z.string().nullable().optional(),
  userEmail: z.string().optional(),
  gatewayBaseUrl: z.string(),
  gatewayApiKey: z.string(),
  gatewayMcpToken: z.string().optional(),
  delegation: McpEndpointSchema.optional(),
  hindsight: McpEndpointSchema.optional(),
  sessionControl: SessionControlAccessSchema.optional(),
  setupScripts: SetupScriptsPayloadSchema.optional(),
  forceInstall: z.boolean().optional(),
  attribution: AttributionHeadersSchema,
  restoreUrl: z.string().nullable().default(null),
  workspaceFiles: z.record(z.string()).default({}),
  env: z.record(z.string()).default({}),
  callbackUrl: z.string().optional(),
})
export type RunnerTurnRequest = z.infer<typeof RunnerTurnRequestSchema>

export const RunnerCheckpointRequestSchema = z.object({
  sessionId: z.string(),
  writerEpoch: z.number().int().min(1),
  uploadUrl: z.string(),
  nativeStatePaths: z.array(z.string()).default([]),
})
export type RunnerCheckpointRequest = z.infer<typeof RunnerCheckpointRequestSchema>

export const RunnerRestoreRequestSchema = z.object({
  sessionId: z.string(),
  writerEpoch: z.number().int().min(1),
  downloadUrl: z.string(),
})
export type RunnerRestoreRequest = z.infer<typeof RunnerRestoreRequestSchema>

export const RunnerActivitySchema = z.object({
  activeTurns: z.number().int().min(0),
  backgroundProcesses: z.number().int().min(0),
  keepAwakeJobs: z.number().int().min(0).optional(),
  jobs: z.array(ManagedJobSchema).optional(),
  canRelease: z.boolean(),
  writerEpoch: z.number().int().min(0),
  sessionId: z.string().nullable(),
  reason: z.string().optional(),
  needsRestore: z.boolean().optional(),
})
export type RunnerActivity = z.infer<typeof RunnerActivitySchema>

export const RunnerApprovalDecisionSchema = z.object({
  approvalId: z.string(),
  approved: z.boolean(),
  reason: z.string().optional(),
})
export type RunnerApprovalDecision = z.infer<typeof RunnerApprovalDecisionSchema>

export const RunnerStreamEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("native_session"), nativeSessionId: z.string() }),
  z.object({ type: z.literal("delta"), text: z.string() }),
  z.object({ type: z.literal("message"), text: z.string() }),
  z.object({ type: z.literal("tool_call"), callId: z.string(), name: z.string(), input: z.record(z.unknown()) }),
  z.object({ type: z.literal("tool_result"), callId: z.string(), output: z.string(), isError: z.boolean().default(false) }),
  z.object({ type: z.literal("approval_request"), approvalId: z.string(), toolName: z.string(), summary: z.string(), input: z.record(z.unknown()) }),
  z.object({ type: z.literal("status"), message: z.string() }),
  z.object({ type: z.literal("interrupted") }),
  z.object({ type: z.literal("complete"), text: z.string(), usage: z.record(z.number()).optional() }),
  z.object({ type: z.literal("error"), message: z.string() }),
])
export type RunnerStreamEvent = z.infer<typeof RunnerStreamEventSchema>
