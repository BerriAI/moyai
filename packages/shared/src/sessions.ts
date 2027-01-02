import { z } from "zod"
import { Mentions } from "./skills.js"
import { PermissionModeSchema, RuntimeProfileSchema } from "./catalog.js"
import { ReasoningEffortSchema } from "./model-policy.js"
import { UploadIds } from "./uploads.js"
import { TalkTurns } from "./talk.js"

export const SessionStatusSchema = z.enum([
  "idle",
  "allocating",
  "running",
  "waiting_approval",
  "checkpointing",
  "paused",
  "failed",
  "archived",
])
export type SessionStatus = z.infer<typeof SessionStatusSchema>

export const RunStatusSchema = z.enum([
  "queued",
  "running",
  "waiting_approval",
  "completed",
  "interrupted",
  "failed",
])
export type RunStatus = z.infer<typeof RunStatusSchema>

export const ApprovalStatusSchema = z.enum(["pending", "approved", "denied", "expired"])
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>

export const BoardStageSchema = z.enum(["backlog", "in_progress", "needs_input", "in_review", "done"])
export type BoardStage = z.infer<typeof BoardStageSchema>
export const ManualBoardStageSchema = z.enum(["backlog", "in_review", "done"])
export type ManualBoardStage = z.infer<typeof ManualBoardStageSchema>

export const SessionPullRequestSummarySchema = z.object({
  repository: z.string(),
  prNumber: z.number().int(),
  branch: z.string(),
  status: z.string(),
})
export type SessionPullRequestSummary = z.infer<typeof SessionPullRequestSummarySchema>

export type SessionFolder = { id: string; name: string; isDefault?: boolean }

export const SessionGoalCriterionSchema = z.object({
  text: z.string(),
  status: z.enum(["pending", "passed", "failed"]),
  evidence: z.string().optional(),
})
export type SessionGoalCriterion = z.infer<typeof SessionGoalCriterionSchema>

export const SessionGoalSchema = z.object({
  objective: z.string(),
  criteria: z.array(SessionGoalCriterionSchema),
  state: z.enum(["active", "verifying", "paused", "blocked", "done", "cancelled", "expired"]),
  note: z.string(),
  ticks: z.number().int().min(0),
  maxTicks: z.number().int().min(1).nullable(),
  expiresAt: z.string().nullable(),
  updatedAt: z.string(),
})
export type SessionGoal = z.infer<typeof SessionGoalSchema>

// One person's cheer on a picture or video a session showed. `name` is theirs as it was when they cheered.
export const MediaCheerSchema = z.object({ userId: z.string(), name: z.string() })
export type MediaCheer = z.infer<typeof MediaCheerSchema>
/** Who cheered each file, by file name, in the order they cheered. */
export const MediaCheersSchema = z.record(z.string(), z.array(MediaCheerSchema))
export type MediaCheers = z.infer<typeof MediaCheersSchema>
export const MediaCheerInputSchema = z.object({ cheered: z.boolean() }).strict()
/** What a `media_cheered` event carries: everyone who cheers the file now. */
export const MediaCheeredSchema = z.object({ name: z.string(), cheers: z.array(MediaCheerSchema) })

export const SessionSchema = z.object({
  id: z.string(),
  title: z.string(),
  titleEdited: z.boolean().optional(),
  userId: z.string(),
  teamId: z.string().nullable().default(null),
  folderId: z.string().nullable().default(null),
  pinned: z.boolean().optional(),
  parentSessionId: z.string().nullable().default(null),
  linkedFromSessionId: z.string().nullable().default(null),
  botId: z.string().nullable().default(null),
  isBotChat: z.boolean().optional(),
  // Only the owner can open it, and only related sessions can reach it. Never cleared.
  incognito: z.boolean().optional(),
  // An incognito chat that leaves out what Moyai knows about its owner. Set when it starts and never cleared.
  unpersonalized: z.boolean().optional(),
  botChatModelOverride: z.boolean().optional(),
  // Computed on authenticated session detail responses. Never accepted as input.
  botPersonalTools: z.boolean().optional(),
  // Computed on authenticated session detail and list responses. Never accepted as input.
  goal: SessionGoalSchema.nullable().optional(),
  // When the session's next timer wakes it. Computed on authenticated session list responses, for the owner only.
  // Never accepted as input.
  checkInAt: z.string().optional(),
  // Whether the parent session is waiting on an unfinished turn of this child: its result will wake the parent.
  // Computed on authenticated session list responses. Never accepted as input.
  wakesParent: z.boolean().optional(),
  // The owner's name, for a viewer who reached this session through its Slack channel.
  // Computed on authenticated responses. Never accepted as input.
  sharedBy: z.string().optional(),
  // Who cheered each picture or video this session showed, by file name, in the order they cheered.
  // Computed on authenticated session detail responses. Never accepted as input.
  cheers: MediaCheersSchema.optional(),
  automationId: z.string().nullable().optional(),
  taskKey: z.string().nullable().optional(),
  harnessId: z.string(),
  blueprintId: z.string(),
  modelId: z.string(),
  // Null or absent means the model's default; set only for models that support it.
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
  runtimeProfile: RuntimeProfileSchema.default("portable"),
  // Absent means the harness default from harnesses.json.
  permissionMode: PermissionModeSchema.optional(),
  status: SessionStatusSchema.default("idle"),
  boardStage: BoardStageSchema.nullable().optional(),
  // One line the agent wrote about what it is waiting on the user for. The user's next message clears it.
  needsYou: z.string().nullable().optional(),
  // Follow-up tasks the agent suggested when its turn ended. The user's next message clears them.
  nextSteps: z.array(z.string()).nullable().optional(),
  /** What the agent is doing now: the short label of its latest tool call. Cleared by the next message and when the run that named it finishes. */
  activity: z.string().nullable().optional(),
  /** The picture or video the session last showed, as `images/<name>` or `media/<name>`, for its sidebar row. */
  proof: z.string().nullable().optional(),
  pullRequests: z.array(SessionPullRequestSummarySchema).optional(),
  backlogDraft: z.object({ content: z.string(), mentions: Mentions.optional() }).nullable().optional(),
  nativeSessionId: z.string().nullable().default(null),
  sandboxId: z.string().nullable().default(null),
  sandboxEndpoint: z.string().nullable().default(null),
  sandboxBootId: z.string().uuid().nullable().optional(),
  workspaceRestartNotice: z.string().nullable().optional(),
  writerEpoch: z.number().int().min(0).default(0),
  checkpointStartedAt: z.string().nullable().optional(),
  // Whether the session was failed when its latest checkpoint started, since "checkpointing" hides that.
  checkpointAfterFailure: z.boolean().optional(),
  // Whether the checkpoint in progress is a save that leaves the sandbox and the agent's processes running.
  checkpointKeepsSandbox: z.boolean().optional(),
  // The sandbox whose workspace was too large or slow to save while it runs. Shared by every server replica.
  liveSaveRefusedFor: z.string().nullable().optional(),
  // Backoff after a failed idle checkpoint, shared by every server replica. It applies only while the
  // session keeps this sandbox and has not been active since.
  idleCheckpointRetry: z.object({
    sandboxId: z.string(),
    lastActiveAt: z.string(),
    failures: z.number().int().min(1),
    retryAt: z.string(),
    reason: z.enum(["workspace_too_large", "archive_deadline_exceeded"]).optional(),
  }).nullable().optional(),
  latestCheckpointKey: z.string().nullable().default(null),
  // Native session captured by latestCheckpointKey. Null or absent when unknown: a checkpoint
  // published before this was recorded, or one inherited from another harness.
  checkpointNativeSessionId: z.string().nullable().optional(),
  latestEventSeq: z.number().int().min(0).default(0),
  // Included only in the owner's session list, including live snapshots.
  lastUserMessage: z.object({ at: z.string(), text: z.string() }).optional(),
  lastActiveAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type Session = z.infer<typeof SessionSchema>

export const RunSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  operationKey: z.string(),
  initiatorUserId: z.string().nullable().optional(),
  initiatorSource: z.enum(["web", "slack", "teams", "automation", "connector", "delegation", "system"]).optional(),
  status: RunStatusSchema,
  prompt: z.string(),
  harnessId: z.string(),
  modelId: z.string(),
  // Snapshot at admission so queued and recovered turns keep their original settings.
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
  sandboxId: z.string().nullable().default(null),
  writerEpoch: z.number().int().min(0),
  traceId: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  startedAt: z.string(),
  // When the first attempt left the queue and began executing. startedAt is
  // submission time, so startedAt→executingAt is queue wait behind the
  // session's previous turn.
  executingAt: z.string().nullable().optional(),
  finishedAt: z.string().nullable().default(null),
})
export type Run = z.infer<typeof RunSchema>

export const SessionEventKindSchema = z.enum([
  "user_message",
  "conversation_changed",
  "task_started",
  "task_result",
  "assistant_delta",
  "assistant_segment",
  "thought_delta",
  "plan",
  "assistant_message",
  "talk_turn",
  "tool_call",
  "tool_result",
  "generated_image",
  "artifact_published",
  "shared_file",
  "media_cheered",
  "preview_published",
  "gateway_artifact",
  "skill_loaded",
  "approval_request",
  "approval_decision",
  "approval_expired",
  "sandbox_allocated",
  "sandbox_checkpointed",
  "sandbox_checkpoint_failed",
  "sandbox_released",
  "sandbox_resumed",
  "harness_switched",
  "status",
  "error",
])
export type SessionEventKind = z.infer<typeof SessionEventKindSchema>

export const SessionEventSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  runId: z.string().nullable().default(null),
  seq: z.number().int().min(1),
  kind: SessionEventKindSchema,
  payload: z.record(z.unknown()),
  createdAt: z.string(),
})
export type SessionEvent = z.infer<typeof SessionEventSchema>

export const ApprovalSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  runId: z.string(),
  toolName: z.string(),
  summary: z.string(),
  input: z.record(z.unknown()).default({}),
  status: ApprovalStatusSchema.default("pending"),
  decidedBy: z.string().nullable().default(null),
  decidedAt: z.string().nullable().default(null),
  always: z.boolean().optional(),
  createdAt: z.string(),
})
export type Approval = z.infer<typeof ApprovalSchema>

// The runner assigns a random UUID. Share its first two groups for display only.
export function approvalReference(id: string) {
  return `Tool request #${id.slice(0, 13)}`
}

export const CreateSessionInputSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  prompt: z.string().optional(),
  mentions: Mentions.optional(),
  harnessId: z.string().optional(),
  blueprintId: z.string().default("portable-default"),
  modelId: z.string().optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  folderId: z.string().nullable().optional(),
  boardStage: z.literal("backlog").optional(),
  parentSessionId: z.string().nullable().optional(),
  botId: z.string().nullable().optional(),
  operationKey: z.string().optional(),
  incognito: z.boolean().optional(),
  unpersonalized: z.boolean().optional(),
  uploadIds: UploadIds,
  /** What was said in a call on Home before this session existed. It opens the session, ahead of the prompt. */
  talk: TalkTurns.optional(),
})
export type CreateSessionInput = z.infer<typeof CreateSessionInputSchema>

export const SendMessageInputSchema = z.object({
  content: z.string().min(1),
  mentions: Mentions.optional(),
  modelId: z.string().optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  operationKey: z.string().optional(),
  uploadIds: UploadIds,
})
export type SendMessageInput = z.infer<typeof SendMessageInputSchema>

export const SwitchHarnessInputSchema = z.object({
  inPlace: z.boolean().optional(),
  harnessId: z.string().min(1),
  modelId: z.string().optional(),
  fallbackModelId: z.string().optional(),
  blueprintId: z.string().optional(),
})
export type SwitchHarnessInput = z.infer<typeof SwitchHarnessInputSchema>
