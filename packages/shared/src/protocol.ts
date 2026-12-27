import { z } from "zod"
import { secret, secretOrEmpty, type Secret } from "./secret.js"
import { ModelPolicySchema } from "./model-policy.js"
import { SkillSelection } from "./skills.js"
import { HarnessEntrySchema, PermissionModeSchema, PrepareCommands } from "./catalog.js"
import type { WorkloadIdentityDenial } from "./workload-identity.js"

export const RUNNER_RESET_TTL_MS = 15_000
/** Deadline the PostgreSQL checkpoint relay enforces on a single upload or download transfer. */
export const CHECKPOINT_TRANSFER_TIMEOUT_MS = 5 * 60_000
/** Slack the runner's upload keeps past the relay deadline so the relay, not the client, reports the timeout. */
export const CHECKPOINT_UPLOAD_MARGIN_MS = 15_000
/** Runner-side budget for the checkpoint PUT: slightly longer than the relay's own transfer deadline. */
export const CHECKPOINT_UPLOAD_TIMEOUT_MS = CHECKPOINT_TRANSFER_TIMEOUT_MS + CHECKPOINT_UPLOAD_MARGIN_MS
// File transfers run in parallel before prompt delivery. The steering RPC
// must allow this time in addition to its normal round-trip deadline.
export const INPUT_TRANSFER_TIMEOUT_MS = 45_000
export const GATEWAY_REQUEST_BYTES = 16 * 1024 * 1024
export const GATEWAY_MCP_ERROR_HEADER = "x-moyai-mcp-error"
export const GATEWAY_MCP_AUTH_EXPIRED = {
  error: "LiteLLM MCP authentication expired. Sign in again before retrying.",
  code: "auth_expired", retryable: false,
} as const
export const GATEWAY_MCP_CREDENTIAL_REJECTED = {
  error: "LiteLLM rejected the configured MCP credential. Ask an administrator to update it before retrying.",
  code: "credential_rejected", retryable: false,
} as const
export type GatewayMcpAuthFailure = typeof GATEWAY_MCP_AUTH_EXPIRED | typeof GATEWAY_MCP_CREDENTIAL_REJECTED
export const RunnerResetSchema = z.object({
  challenge: z.string().guid(),
  nonce: z.string().guid(),
  expiresAt: z.number().int(),
  sessionId: z.string().min(1),
  action: z.enum(["bind", "release"]),
  origins: z.array(z.string()).max(3),
}).strict()

export type RunnerReset = z.infer<typeof RunnerResetSchema>

export const AttributionHeadersSchema = z.object({
  "x-moyai-user-id": z.string(),
  "x-moyai-team-id": z.string().optional(),
  "x-moyai-session-id": z.string(),
  "x-moyai-run-id": z.string(),
  "x-moyai-harness-id": z.string(),
  "x-litellm-session-id": z.string().optional(),
  "x-litellm-tags": z.string().optional(),
  "user-agent": z.string().optional(),
  traceparent: z.string().optional(),
  tracestate: z.string().optional(),
})
export type AttributionHeaders = z.infer<typeof AttributionHeadersSchema>

export const ConversationMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
})
export type ConversationMessage = z.infer<typeof ConversationMessageSchema>

export const McpEndpointSchema = z.object({ url: z.string().url(), token: secret(z.string().trim().min(1)) })

const SecretSourceId = z.string().min(1).max(64)
const SecretPath = z.array(z.string().min(1).max(512)).max(16)
export const SecretList = z.object({
  source: SecretSourceId,
  path: SecretPath,
  query: z.string().max(256).optional(),
  offset: z.number().int().min(0).max(1_000_000).optional(),
}).strict()
export const SecretRead = z.object({ source: SecretSourceId, path: SecretPath.min(1) }).strict()
export const SecretRequest = z.discriminatedUnion("action", [
  SecretList.extend({ action: z.literal("list") }), SecretRead.extend({ action: z.literal("read") }),
])
export type SecretRequest = z.infer<typeof SecretRequest>

/** `api.example.com`, or with a port other than 443. */
export const SecretHost = z.string().trim().toLowerCase().max(260)
  .refine(host => URL.canParse(`https://${host}`) && new URL(`https://${host}`).host === host)
/** A secret that the runner sends only to its host. The agent gets a placeholder. */
export const RelayedSecret = z.object({ host: SecretHost, value: secret() })
export type RelayedSecret = z.infer<typeof RelayedSecret>

/** Lets one run look things up in one connected secret manager. `levels` names the parts of a path. */
const SecretSourceGrant = z.object({ id: SecretSourceId, label: z.string().min(1), levels: z.array(z.string().min(1)), token: secret() })
export type SecretSourceGrant = z.infer<typeof SecretSourceGrant>

// Only these public explanations may cross from the image relay to the agent.
export const imageFailureReasons = {
  catalog: "LiteLLM could not list the available image models. No image request was sent.",
  catalog_timeout: "The LiteLLM model lookup timed out. No image request was sent.",
  no_model: "Moyai couldn’t find a model that supports this image operation in the available catalog. No image request was sent.",
  no_image: "The Responses endpoint returned no image generation result. Check the model’s image tool support.",
  invalid_image: "LiteLLM returned an unreadable image. Expected inline PNG, JPEG or WebP data.",
  invalid_reference: "Use a PNG, JPEG or WebP reference image.",
  rejected: "LiteLLM rejected the image request. Check the model and image parameters.",
  denied: "This account or model cannot generate images. Check LiteLLM access.",
  rate_limit: "LiteLLM’s image rate limit was reached.",
  timeout: "The image request timed out. Delivery is unknown.",
  upstream: "The image provider failed to process the request.",
  transport: "Moyai could not complete the image request to LiteLLM.",
} as const

export const MAX_IMAGE_REFERENCES = 16
const encodedImage = z.string().min(1).max(GATEWAY_REQUEST_BYTES)

export const ImageRequestSchema = z.object({
  prompt: z.string().trim().min(1),
  image_model: z.string().trim().min(1).optional(),
  quality: z.enum(["low", "medium", "high"]).optional(),
  // Only the runner reads workspace paths. The relay never fetches a URL.
  referenceBase64: z.union([encodedImage, z.array(encodedImage).min(1).max(MAX_IMAGE_REFERENCES)]).optional(),
}).strict()

export const GeneratedImageName = z.string().regex(/^image-[a-f0-9-]{36}\.(png|jpeg|webp)$/)

// Only trusted ingress adapters supply attachment references. The provider
// reads the bytes separately so event replay never carries binary content.
export const InputFiles = z.object({
  messageId: z.string().min(1),
  files: z.array(z.object({ id: z.string().min(1), name: z.string().optional() })),
})
export type InputFiles = z.infer<typeof InputFiles>

export const RunnerTurnRequestSchema = z.object({
  sessionId: z.string(),
  runId: z.string(),
  writerEpoch: z.number().int().min(1),
  initiatorUserId: z.string().nullable().optional(),
  nativeStateKey: secret(z.string().regex(/^[A-Za-z0-9_-]{43}$/)).optional(),
  prompt: z.string().min(1),
  workspaceInstructions: z.string().min(1).optional(),
  workspacePreparation: z.object({
    commands: PrepareCommands.min(1),
    expiresAt: z.number().int(),
    signature: z.string().regex(/^[\w-]{86}$/),
  }).optional(),
  // An automation's owner-authored condition. Runs in the sandbox after
  // workspace preparation; a non-zero exit ends the turn before the harness.
  condition: z.object({
    script: z.string().min(1).max(8192),
    expiresAt: z.number().int(),
    signature: z.string().regex(/^[\w-]{86}$/),
  }).optional(),
  inputFiles: InputFiles.optional(),
  uploadToken: secret().optional(),
  publication: z.object({
    token: secret(),
    previewsEnabled: z.boolean(),
    previewKey: secret().optional(),
  }).optional(),
  history: z.array(ConversationMessageSchema).default([]),
  // "handoff": the prompt already embeds the prior conversation, so a new native session
  // must not also be given the history.
  priorContext: z.literal("handoff").optional(),
  harness: HarnessEntrySchema,
  // Admin-managed settings document deep-merged into the harness's native
  // config file in the workspace before the harness starts.
  harnessSettings: z.record(z.string(), z.unknown()).optional(),
  modelId: z.string(),
  // Absent means the harness default, so older control planes get the same behavior.
  permissionMode: PermissionModeSchema.optional(),
  nativeSessionId: z.string().nullable().default(null),
  gatewayBaseUrl: z.string(),
  gatewayApiKey: secretOrEmpty(),
  gitHubRefresh: z.object({ capability: secret(), expiresAt: z.number().finite(), repositories: z.array(z.string()) }).optional(),
  // Relays on the Moyai server that hold the GitHub credentials. `hosts` are the other Git hosts behind the first one.
  gitRelay: z.object({
    baseUrl: z.string().min(1), token: secret(), hosts: z.array(z.string()).optional(),
    identities: z.record(z.string(), z.unknown()).optional(),
  }).optional(),
  gitHubApiRelay: z.object({ baseUrl: z.string().min(1), token: secret() }).optional(),
  // Per-turn grant for minting workload identity OIDC tokens from inside the sandbox.
  workloadIdentity: z.object({ url: z.string().min(1), capability: secret(), expiresAt: z.number().finite() }).optional(),
  workloadIdentityDenial: z.literal("not_session_owner" satisfies WorkloadIdentityDenial).optional(),
  gatewayModelMetadata: z.object({ nonChat: z.array(z.string()), policy: ModelPolicySchema.optional() }).optional(),
  gatewayMcpToken: secretOrEmpty().optional(),
  gatewayMcpScope: z.string().optional(),
  // APIs and databases the agent can use through LiteLLM, which holds their keys. `url` is a relay on the Moyai server.
  gatewayServices: z.object({
    url: z.string().min(1),
    token: secret(),
    available: z.array(z.object({
      name: z.string().min(1),
      type: z.enum(["http", "postgres"]).default("http"),
      url: z.string(),
      hosts: z.array(z.string()).default([]),
      howToUse: z.string(),
      connectUrl: z.string().optional(),
      allow: z.array(z.object({ methods: z.array(z.string()), paths: z.array(z.string()), asks: z.boolean() })),
    })).min(1),
  }).optional(),
  gatewayImageToken: secret().optional(),
  gatewayScriptToken: secret().optional(),
  skills: z.object({ token: secret(), selected: SkillSelection, management: secret().optional() }).optional(),
  slackToken: secret().optional(),
  slackScope: z.enum(["wake"]).optional(),
  slackOrigin: z.boolean().optional(),
  // Also emit each completed assistant message, independently of the transcript.
  streamMessages: z.boolean().optional(),
  progressDeadline: z.number().int().positive().optional(),
  // A workspace request names its reply transport. This never grants access.
  replyServer: z.string().min(1).optional(),
  delegation: McpEndpointSchema.optional(),
  knowledge: McpEndpointSchema.optional(),
  sessionLookup: McpEndpointSchema.optional(),
  secretSources: z.array(SecretSourceGrant).optional(),
  // TODO: Delete this and /api/internal/onepassword once no sandbox from before `secretSources` can
  // still be running. A session's sandbox can outlive several server upgrades.
  onePasswordGrant: secret().optional(),
  orchestration: McpEndpointSchema.optional(),
  acpPeerToken: secret().optional(),
  attribution: AttributionHeadersSchema,
  restoreUrl: z.string().nullable().default(null),
  workspaceFiles: z.record(z.string(), z.string()).default({}),
  // The agent reads all of it. A credential goes in its own secret() field instead.
  env: z.record(z.string(), z.string()).default({}),
  personalSecrets: z.record(z.string(), secret(z.string())).optional(),
  // A runner from before this field ignores it, so the agent goes without these instead of getting the real values.
  relayedSecrets: z.record(z.string(), RelayedSecret).optional(),
  callbackUrl: z.string().optional(),
  computerKey: secretOrEmpty().optional(),
  steeringKey: secret().optional(),
})
export type RunnerTurnRequest = z.infer<typeof RunnerTurnRequestSchema>
type Unsealed<T> = T extends Secret ? string : T extends readonly (infer Item)[] ? Unsealed<Item>[]
  : T extends object ? { [Key in keyof T]: Unsealed<T[Key]> } : T
/** The request as the server sends it, where each secret is still a string. */
export type RunnerTurnRequestWire = Unsealed<RunnerTurnRequest>

export const WORKSPACE_PREPARATION_TTL_MS = 5 * 60_000

export function workspacePreparationPayload(
  turn: Pick<RunnerTurnRequest, "sessionId" | "runId" | "writerEpoch">,
  scope: string,
  commands: string[],
  expiresAt: number,
): Buffer {
  return Buffer.from(JSON.stringify(["moyai-workspace-preparation-v1", turn.sessionId, turn.runId, turn.writerEpoch, scope, commands, expiresAt]))
}

export function automationConditionPayload(
  turn: Pick<RunnerTurnRequest, "sessionId" | "runId" | "writerEpoch">,
  scope: string,
  script: string,
  expiresAt: number,
): Buffer {
  return Buffer.from(JSON.stringify(["moyai-automation-condition-v1", turn.sessionId, turn.runId, turn.writerEpoch, scope, script, expiresAt]))
}

export const RUNNER_SANDBOX_ID_HEADER = "x-moyai-runner-sandbox-id"
export const RUNNER_BOOT_ID_HEADER = "x-moyai-runner-boot-id"
export const RUNNER_TURN_SCOPE_HEADER = "x-moyai-runner-turn-scope"
export const RUNNER_SCOPED_TURN_CONTENT_TYPE = "application/vnd.moyai.scoped-turn+json"
export const RUNNER_TURN_INTERRUPTED_HEADER = "x-moyai-runner-turn-interrupted"
// A 409 whose body carries this code was rejected before any admission or
// workspace claim: the reservation (admission scope, session, writer epoch)
// is intact and nothing ran, so the same submission may be retried once the
// runner finishes its workspace operation. A STALE_WRITER 409 never is.
export const RUNNER_BUSY_CODE = "RUNNER_BUSY"
export const RUNNER_ADMISSION_SCOPE_MISMATCH = "admission_scope_mismatch"

export const RunnerSteerRequestSchema = z.object({
  sessionId: z.string().min(1),
  writerEpoch: z.number().int().positive(),
  operationKey: z.string().min(1),
  text: z.string().min(1),
  inputFiles: InputFiles.optional(),
}).strict()
export type RunnerSteerRequest = z.infer<typeof RunnerSteerRequestSchema>
export const SteeringOutcome = z.enum(["injected", "promptRequired", "pending", "uncertain"])
export type SteeringOutcome = z.infer<typeof SteeringOutcome>

export const RunnerCheckpointRequestSchema = z.object({
  sessionId: z.string(),
  writerEpoch: z.number().int().min(1),
  uploadUrl: z.string(),
  nativeStatePaths: z.array(z.string()).default([]),
  archiveBudgetMs: z.number().int().nonnegative().optional(),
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
  canRelease: z.boolean(),
  writerEpoch: z.number().int().min(0),
  sessionId: z.string().nullable(),
  sandboxId: z.string().optional(),
  bootId: z.string().guid().optional(),
  reason: z.string().optional(),
  needsRestore: z.boolean().optional(),
  canStartTurn: z.boolean().optional(),
  resetting: z.boolean().optional(),
  turnAdmissionScope: z.string().guid().optional(),
  supportsWorkspacePreparation: z.boolean().optional(),
  supportsConditionScripts: z.boolean().optional(),
  supportsPreparedMcpAttach: z.boolean().optional(),
})
export type RunnerActivity = z.infer<typeof RunnerActivitySchema>

export const RunnerApprovalDecisionSchema = z.object({
  approvalId: z.string(),
  approved: z.boolean(),
  // Approve this request and every later one in the turn without asking.
  always: z.boolean().optional(),
  reason: z.string().optional(),
})
export type RunnerApprovalDecision = z.infer<typeof RunnerApprovalDecisionSchema>

export const TOOL_ACTIVITY_LIMITS = { command: 2048, output: 8192, path: 512, editText: 4096, edits: 8 } as const
export const THOUGHT_STREAM_LIMITS = { maxBytes: 8192 } as const
export const PLAN_LIMITS = { entries: 32, content: 256 } as const

export const PlanEntrySchema = z.object({
  content: z.string().min(1).max(PLAN_LIMITS.content),
  status: z.enum(["pending", "in_progress", "completed"]),
  priority: z.enum(["high", "medium", "low"]).optional(),
})
export type PlanEntry = z.infer<typeof PlanEntrySchema>

export const ToolActivityDetailsSchema = z.object({
  kind: z.enum(["execute", "edit"]).optional(),
  command: z.string().max(TOOL_ACTIVITY_LIMITS.command).optional(),
  path: z.string().min(1).max(TOOL_ACTIVITY_LIMITS.path).optional(),
  output: z.string().max(TOOL_ACTIVITY_LIMITS.output).optional(),
  stderr: z.string().max(TOOL_ACTIVITY_LIMITS.output).optional(),
  exitCode: z.number().int().safe().optional(),
  edits: z.array(z.object({
    path: z.string().min(1).max(TOOL_ACTIVITY_LIMITS.path),
    oldText: z.string().max(TOOL_ACTIVITY_LIMITS.editText).nullable(),
    newText: z.string().max(TOOL_ACTIVITY_LIMITS.editText),
    truncated: z.boolean().optional(),
  })).max(TOOL_ACTIVITY_LIMITS.edits).optional(),
  editsTruncated: z.boolean().optional(),
})
export type ToolActivityDetails = z.infer<typeof ToolActivityDetailsSchema>

export const RunnerStreamEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("prepared_mcp_prompt") }),
  // Null retires the adapter transcript. Continue from Moyai's redacted history.
  z.object({ type: z.literal("native_session"), nativeSessionId: z.string().nullable() }),
  z.object({ type: z.literal("delta"), text: z.string(), ttfr: z.object({
    preparationMs: z.number().int().nonnegative(),
    setupMs: z.number().int().nonnegative(),
    promptMs: z.number().int().nonnegative(),
    modelMs: z.number().int().nonnegative().optional(),
  }).optional() }),
  z.object({ type: z.literal("generated_image"), name: GeneratedImageName }),
  z.object({ type: z.literal("thought_delta"), text: z.string().max(THOUGHT_STREAM_LIMITS.maxBytes) }),
  z.object({ type: z.literal("plan"), entries: z.array(PlanEntrySchema).max(PLAN_LIMITS.entries) }),
  z.object({ type: z.literal("message"), text: z.string() }),
  z.object({ type: z.literal("peer_direction"), operationKey: z.string().min(1), text: z.string().min(1) }),
  z.object({ type: z.literal("tool_call"), callId: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()), details: ToolActivityDetailsSchema.optional() }),
  z.object({ type: z.literal("tool_result"), callId: z.string(), output: z.string(), isError: z.boolean().default(false), details: ToolActivityDetailsSchema.optional() }),
  z.object({ type: z.literal("approval_request"), approvalId: z.string(), toolName: z.string(), summary: z.string(), input: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal("approval_expired"), approvalId: z.string() }),
  z.object({ type: z.literal("status"), message: z.string(), code: z.enum(["reply_unavailable", "checkpoint_missing", "long_wait"]).optional() }),
  z.object({ type: z.literal("interrupted"), reason: z.literal("sandbox_shutdown").optional() }),
  z.object({
    type: z.literal("complete"),
    text: z.string(),
    segments: z.array(z.string()).optional(),
    usage: z.record(z.string(), z.number()).optional(),
    // The turn ended on a dropped invisible-only segment: an intentionally
    // blank reply. Without it the previous visible segment looks final.
    blankFinal: z.boolean().optional(),
    // The automation's condition script exited non-zero, so the harness never
    // started and the run cost no LLM calls.
    conditionNotMet: z.boolean().optional(),
  }),
  z.object({ type: z.literal("error"), message: z.string() }),
])
export type RunnerStreamEvent = z.infer<typeof RunnerStreamEventSchema>

const runnerEventControlFields = new Set([
  "type", "approvalId", "callId", "nativeSessionId", "operationKey", "reason", "code",
])

export function redactRunnerEvent(event: RunnerStreamEvent, secrets: readonly string[]): RunnerStreamEvent {
  if (!secrets.length) return event
  const redact = (value: string) => {
    for (const secret of secrets) if (secret) value = value.replaceAll(secret, "[REDACTED]")
    return value
  }
  const walk = (value: unknown, input = false): unknown => {
    if (typeof value === "string") return redact(value)
    if (Array.isArray(value)) return value.map(item => walk(item, input))
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
      .map(([key, item]) => [input ? redact(key) : key, walk(item, input)]))
    return value
  }
  return Object.fromEntries(Object.entries(event).map(([key, value]) => [
    key, runnerEventControlFields.has(key) || (event.type === "generated_image" && key === "name")
      ? value : walk(value, key === "input"),
  ])) as RunnerStreamEvent
}

// Zero-width and other Unicode format characters (U+200B…U+200F, U+2060,
// U+FEFF, U+00AD, …) survive String.prototype.trim() but render as nothing,
// and Slack strips them on chat.postMessage. A reply made only of them must
// count as blank, or it gets delivered as an empty-looking message.
const invisibleCharacters = /\p{Cf}/gu
// A model told to reply with whitespace can write the blank as an HTML entity
// instead ("&nbsp;"). Slack shows that text literally, so a reply made only of
// blank entities must count as blank too.
const blankEntities = /&(?:nbsp|ensp|emsp|thinsp|zwnj|zwj|lrm|rlm|shy|#(\d{1,7})|#x([0-9a-f]{1,6}));/gi

export function hasVisibleText(text: string): boolean {
  // Strip format characters first so one inside an entity cannot hide it.
  const shown = text.replace(invisibleCharacters, "")
  return Boolean(shown.replace(blankEntities, (entity, decimal?: string, hex?: string) => {
    if (!decimal && !hex) return ""
    const code = decimal ? Number(decimal) : parseInt(hex!, 16)
    if (code <= 0 || code > 0x10ffff) return entity
    return String.fromCodePoint(code).replace(invisibleCharacters, "").trim() ? entity : ""
  }).trim())
}

// The progress notice for a turn that reaches for tools before speaking. The
// name patterns cover the common harness vocabularies; an unrecognized tool
// still gets a truthful generic notice. Shared so the runner and the server
// fallback for runners that predate progressDeadline word the notice the same.
export function toolFirstProgressMessage(toolName: string, detailsKind?: string): string {
  const name = toolName.toLowerCase().split(/[^a-z0-9_]/, 1)[0]
  return detailsKind === "execute" || /^(bash|shell|terminal|exec_command)$/.test(name)
    ? "I’m running a command."
    : detailsKind === "edit" || /^(edit|write|apply_patch|multiedit)$/.test(name) ? "I’m editing files."
      : /^(read|read_file|view)$/.test(name) ? "I’m reading files."
        : /^(search|grep|glob|rg|ls|list_files)$/.test(name) ? "I’m searching the workspace."
          : "I’m using tools to work on this."
}

export function joinTextSegments(segments: readonly string[]): string {
  if (segments.length <= 1) return segments[0] ?? ""
  const nonempty = segments.filter(segment => segment.trim())
  return nonempty.map((segment, i) => {
    let start = 0
    let end = segment.length
    if (i > 0) {
      while (start < end && (segment[start] === "\n" || segment[start] === "\r")) start++
    }
    if (i < nonempty.length - 1) {
      while (end > start && (segment[end - 1] === "\n" || segment[end - 1] === "\r")) end--
    }
    return segment.slice(start, end)
  }).join("\n\n")
}
