import { isChatEndpoint, REASONING_EFFORTS, type ModelPolicy, type ReasoningEffort } from "@moyai/shared"

/** What LiteLLM says a model can do. */
export interface ModelCapabilities extends Pick<ModelPolicy, "maxOutputTokens" | "adaptiveThinking"> {
  chat: boolean | undefined
  reasoning: boolean
  /** Effort levels the model accepts, in ascending order. Absent when unknown or unsupported. */
  supportedEfforts?: ReasoningEffort[]
}

const DEFAULT_EFFORT: ReasoningEffort = "medium"
const chatModes = new Set<unknown>(["chat", "responses"])
const nonChatModes = new Set<unknown>([
  "completion", "text_completion", "embedding", "image_generation", "image_edit", "audio_transcription",
  "audio_speech", "moderation", "rerank", "realtime", "search", "video_generation",
])

/** Who sends a model request. A script chooses its own effort, since a default can need more tokens than its limit allows. */
export type ModelCaller = { kind: "agent"; picked?: ReasoningEffort | null } | { kind: "script" }

/** What Moyai adds to requests for a model: its output limit, and for an agent the picked effort or else the default. */
export function policyFor(model: ModelCapabilities | undefined, caller: ModelCaller): ModelPolicy | undefined {
  if (!model || model.chat === false) return
  const { chat: _, reasoning, supportedEfforts, ...policy } = model
  if (caller.kind === "script") {
    return policy.maxOutputTokens ? { maxOutputTokens: policy.maxOutputTokens, ...(reasoning && { reasoning }) } : undefined
  }
  if (caller.picked && supportedEfforts?.includes(caller.picked)) {
    return { ...policy, reasoningEffort: caller.picked, reasoningEffortPinned: true }
  }
  const reasoningEffort = reasoning && supportedEfforts?.includes(DEFAULT_EFFORT) ? DEFAULT_EFFORT : undefined
  if (policy.maxOutputTokens || reasoningEffort || policy.adaptiveThinking) return { ...policy, reasoningEffort }
}

/** Reads a `/model/info` reply into one entry per model name. */
export function modelCapabilities(body: unknown): Map<string, ModelCapabilities> {
  const rows = record(body).data
  const deployments = new Map<string, ModelCapabilities[]>()
  for (const row of Array.isArray(rows) ? rows : []) {
    const { model_name: id, model_info } = record(row)
    const info = record(model_info)
    if (typeof id !== "string" || !id || info.blocked === true) continue
    const entries = deployments.get(id)
    if (entries) entries.push(deploymentCapabilities(info))
    else deployments.set(id, [deploymentCapabilities(info)])
  }
  return new Map([...deployments].map(([id, entries]) => [id, sharedCapabilities(entries)]))
}

function deploymentCapabilities(info: Record<string, unknown>): ModelCapabilities {
  const { mode, supported_endpoints: endpoints, max_output_tokens: max } = info
  const chat = chatModes.has(mode) || (Array.isArray(endpoints) && endpoints.some(endpoint =>
    typeof endpoint === "string" && isChatEndpoint(endpoint.replace(/^\/?(?:v1\/)?/, ""))))
  return {
    chat: chat || (nonChatModes.has(mode) ? false : undefined),
    reasoning: info.supports_reasoning === true,
    ...(info.supports_adaptive_thinking === true && { adaptiveThinking: true }),
    maxOutputTokens: typeof max === "number" && Number.isSafeInteger(max) && max > 0 ? max : undefined,
    supportedEfforts: deploymentEfforts(info),
  }
}

/** What every deployment behind a model name can do, so a request cannot fail on one of them. */
function sharedCapabilities(entries: ModelCapabilities[]): ModelCapabilities {
  const eligible = entries.filter(entry => entry.chat !== false)
  if (!eligible.length) return { chat: false, reasoning: false }
  const limits = eligible.flatMap(entry => entry.maxOutputTokens ?? [])
  return {
    chat: eligible.some(entry => entry.chat) || undefined,
    reasoning: eligible.every(entry => entry.reasoning),
    ...(eligible.every(entry => entry.adaptiveThinking) && { adaptiveThinking: true }),
    maxOutputTokens: limits.length ? Math.min(...limits) : undefined,
    supportedEfforts: effortsWhere(level => eligible.every(entry => entry.supportedEfforts?.includes(level))),
  }
}

/**
 * From LiteLLM's declared `reasoning_effort_levels` when present, else from its
 * capability flags. Adaptive-thinking models take effort through output_config.
 */
function deploymentEfforts(info: Record<string, unknown>): ReasoningEffort[] | undefined {
  const declared = info.reasoning_effort_levels
  if (Array.isArray(declared)) return effortsWhere(level => declared.includes(level))
  const adaptive = info.supports_adaptive_thinking === true
  if (info.supports_reasoning !== true && !adaptive) return
  const extra: Partial<Record<ReasoningEffort, boolean>> = {
    minimal: info.supports_minimal_reasoning_effort === true,
    xhigh: info.supports_xhigh_reasoning_effort === true,
    max: info.supports_max_reasoning_effort === true || adaptive,
  }
  return effortsWhere(level => extra[level] ?? true)
}

function effortsWhere(accepts: (level: ReasoningEffort) => boolean): ReasoningEffort[] | undefined {
  const levels = REASONING_EFFORTS.filter(accepts)
  return levels.length ? levels : undefined
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
