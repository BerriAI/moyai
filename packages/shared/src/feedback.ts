import { z } from "zod"
import { joinTextSegments } from "./protocol.js"
import type { Session, SessionEvent } from "./sessions.js"
import type { Mention } from "./skills.js"

export const FeedbackStatusSchema = z.enum(["new", "triaged", "exported", "resolved"])
export type FeedbackStatus = z.infer<typeof FeedbackStatusSchema>

export const FeedbackSurfaceSchema = z.enum(["web", "slack"])
export type FeedbackSurface = z.infer<typeof FeedbackSurfaceSchema>

export const FEEDBACK_EXPECTATIONS_MAX = 4000

export const SessionFeedbackInputSchema = z.object({
  expectations: z.string().trim().min(1).max(FEEDBACK_EXPECTATIONS_MAX),
})
export type SessionFeedbackInput = z.infer<typeof SessionFeedbackInputSchema>

export const SessionFeedbackSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  /** Kept with the feedback so the row outlives session deletion. */
  sessionTitle: z.string(),
  /** Who filed it: a directory user id or email on web, a Slack member id on Slack. */
  reporter: z.string(),
  surface: FeedbackSurfaceSchema,
  expectations: z.string(),
  /** The session's latest event seq when /flag ran; the trajectory covers events 1..snapshotSeq. */
  snapshotSeq: z.number().int().min(0),
  /** ATIF v1.8 trajectory rendered at capture time, immune to later session changes. */
  trajectory: z.record(z.unknown()),
  status: FeedbackStatusSchema,
  createdAt: z.string(),
})
export type SessionFeedback = z.infer<typeof SessionFeedbackSchema>

/** List-view projection: everything but the (potentially large) trajectory. */
export type SessionFeedbackSummary = Omit<SessionFeedback, "trajectory">

export function summarizeFeedback({ trajectory: _trajectory, ...summary }: SessionFeedback): SessionFeedbackSummary {
  return summary
}

export function feedbackCommand(prompt: string, mentions?: readonly Mention[]): string | undefined {
  const trimmed = prompt.trim()
  const [command] = trimmed.split(/\s/, 1)
  // "feedback" stays as a hidden alias of the documented "flag"; the web
  // composer takes both the ! and / prefixes.
  if (!/^[!/](?:flag|feedback)$/.test(command)) return undefined
  // A skill mention at the leading token means a skill named "flag" or
  // "feedback" was picked from the hub, not the command typed.
  const leading = prompt.length - prompt.trimStart().length
  if (mentions?.some(mention => mention.kind === "skill" && mention.start === leading)) return undefined
  return stripFeedbackQuotes(trimmed.slice(command.length))
}

export function stripFeedbackQuotes(text: string): string {
  const matched = /^(["'“‘])([\s\S]+)(["'”’])$/.exec(text.trim())
  return matched ? matched[2].trim() : text.trim()
}

// --- ATIF v1.8 (Agent Trajectory Interchange Format), Harbor's active trajectory spec.
// https://github.com/laude-institute/harbor/blob/main/rfcs/0001-trajectory-format.md

export const ATIF_SCHEMA_VERSION = "ATIF-v1.8"

export interface AtifToolCall {
  tool_call_id: string
  function_name: string
  arguments: Record<string, unknown>
}

export interface AtifObservationResult {
  source_call_id: string
  content: string
  extra?: Record<string, unknown>
}

export interface AtifStepMetrics {
  prompt_tokens?: number
  completion_tokens?: number
  cached_tokens?: number
  extra?: Record<string, unknown>
}

export interface AtifStep {
  step_id: number
  source: "system" | "user" | "agent"
  message: string
  timestamp?: string
  reasoning_content?: string
  tool_calls?: AtifToolCall[]
  observation?: { results: AtifObservationResult[] }
  metrics?: AtifStepMetrics
  extra?: Record<string, unknown>
}

export interface AtifTrajectory {
  schema_version: typeof ATIF_SCHEMA_VERSION
  session_id: string
  agent: { name: string; version: string; model_name: string }
  steps: AtifStep[]
  final_metrics?: { total_prompt_tokens?: number; total_completion_tokens?: number }
  extra?: Record<string, unknown>
}

function tokenMetrics(usage: Record<string, unknown>): AtifStepMetrics | undefined {
  const num = (...keys: string[]) => {
    for (const key of keys) {
      const value = usage[key]
      if (typeof value === "number" && Number.isFinite(value)) return value
    }
  }
  const prompt = num("prompt_tokens", "input_tokens")
  const completion = num("completion_tokens", "output_tokens")
  const cached = num("cached_tokens", "cache_read_input_tokens", "cache_read_tokens")
  if (prompt === undefined && completion === undefined && cached === undefined) return { extra: { usage } }
  return {
    ...(prompt !== undefined && { prompt_tokens: prompt }),
    ...(completion !== undefined && { completion_tokens: completion }),
    ...(cached !== undefined && { cached_tokens: cached }),
    extra: { usage },
  }
}

const text = (value: unknown) => typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value)

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Preserve partial output until a completed run supplies its consolidated response. */
export function renderAtifTrajectory(
  session: Pick<Session, "id" | "title" | "harnessId" | "modelId">,
  events: readonly SessionEvent[],
  feedback: { expectations: string; reporter: string; surface: FeedbackSurface; reportedAt: string },
): AtifTrajectory {
  const steps: AtifStep[] = []
  let agentStep: AtifStep | null = null
  let reasoning = ""
  let partial = ""
  const segments: string[] = []
  const calls = new Map<string, AtifToolCall>()
  const open = (timestamp: string): AtifStep => {
    if (!agentStep) {
      agentStep = { step_id: 0, source: "agent", message: "", timestamp }
      steps.push(agentStep)
    }
    return agentStep
  }
  const flush = () => {
    if (agentStep && reasoning) agentStep.reasoning_content = reasoning
    if (agentStep && !agentStep.message) agentStep.message = joinTextSegments([...segments, partial])
    agentStep = null
    reasoning = ""
    partial = ""
    segments.length = 0
    calls.clear()
  }
  for (const event of events) {
    const payload = event.payload
    switch (event.kind) {
      case "user_message":
        flush()
        steps.push({
          step_id: 0, source: payload.automatic === true ? "system" : "user",
          message: text(payload.text), timestamp: event.createdAt,
        })
        break
      case "thought_delta":
        open(event.createdAt)
        reasoning += text(payload.text)
        break
      case "assistant_delta":
        open(event.createdAt)
        partial += text(payload.text ?? payload.message)
        break
      case "assistant_segment": {
        open(event.createdAt)
        // A segment closes its deltas and can also arrive without deltas.
        const segment = text(payload.text ?? payload.message) || partial
        if (segment && (partial || segments.at(-1) !== segment)) segments.push(segment)
        partial = ""
        break
      }
      case "tool_call": {
        const step = open(event.createdAt)
        const id = text(payload.callId)
        const details = record(payload.details)
        const previous = calls.get(id)
        if (previous) {
          Object.assign(previous.arguments, details, record(payload.input))
          break
        }
        const call = {
          tool_call_id: id, function_name: text(payload.name),
          arguments: { ...details, ...record(payload.input) },
        }
        calls.set(id, call)
        step.tool_calls ??= []
        step.tool_calls.push(call)
        break
      }
      case "tool_result": {
        const step = open(event.createdAt)
        const details = record(payload.details)
        const extra = { ...details, ...(payload.isError === true && { is_error: true }) }
        step.observation ??= { results: [] }
        step.observation.results.push({
          source_call_id: text(payload.callId),
          content: text(payload.output) || text(details.output ?? details.stderr),
          ...(Object.keys(extra).length > 0 && { extra }),
        })
        break
      }
      case "assistant_message": {
        const step = open(event.createdAt)
        step.message = text(payload.text)
        if (payload.usage && typeof payload.usage === "object") {
          step.metrics = tokenMetrics(payload.usage as Record<string, unknown>)
        }
        flush()
        break
      }
      case "error":
        flush()
        steps.push({
          step_id: 0, source: "agent", message: "", timestamp: event.createdAt,
          extra: { error: text(payload.message), ...(payload.status !== undefined && { status: payload.status }) },
        })
        break
      case "harness_switched":
        flush()
        break
      default:
        break
    }
  }
  flush()
  steps.forEach((step, index) => { step.step_id = index + 1 })
  const totals = steps.reduce((sum, step) => ({
    prompt: sum.prompt + (step.metrics?.prompt_tokens ?? 0),
    completion: sum.completion + (step.metrics?.completion_tokens ?? 0),
  }), { prompt: 0, completion: 0 })
  return {
    schema_version: ATIF_SCHEMA_VERSION,
    session_id: session.id,
    agent: { name: "moyai", version: session.harnessId, model_name: session.modelId },
    steps,
    ...((totals.prompt || totals.completion) && {
      final_metrics: { total_prompt_tokens: totals.prompt, total_completion_tokens: totals.completion },
    }),
    extra: {
      moyai: {
        session_title: session.title,
        harness_id: session.harnessId,
        feedback: {
          expectations: feedback.expectations,
          reporter: feedback.reporter,
          surface: feedback.surface,
          reported_at: feedback.reportedAt,
        },
      },
    },
  }
}
