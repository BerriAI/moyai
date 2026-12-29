import { SpanStatusCode, type Attributes } from "@opentelemetry/api"
import { WebAPIPlatformError } from "@slack/web-api"
import { getTracer } from "../telemetry.js"

type Disposition = "rejected" | "filtered" | "deduped" | "stored" | "cancelled" | "lease_acquired"
  | "lease_contended" | "ignored" | "notice_sent" | "admitted" | "failed" | "handled"

export type SlackReason = "not_configured" | "invalid_signature" | "url_verification" | "unsupported_event_type"
  | "not_mention_or_dm" | "bot_author" | "unsupported_subtype" | "installation_changed" | "wrong_team"
  | "invalid_event" | "managed_app_mismatch" | "mention_copy" | "aside" | "addressed_to_other" | "sender_unlinked" | "needs_sign_in"
  | "unowned_thread" | "edit_or_delete" | "withdrawn" | "duplicate_message" | "waiting_for_mention"
  | "received" | "recovered" | "lease_lost" | "thread_muted" | "dispatch_error" | "recovery_error"
  | "webhook_error" | "managed_app_unavailable" | "not_allowed_to_steer" | "turn_queued"
  | "no_turn" | "link_changed" | "command" | "admission_expired" | "inactive_conversation" | "direction_injected"
  | "unchanged_message" | "waiting_for_link" | "link_confirmed" | "link_wait_expired" | "link_ticket_unavailable"
  | "link_ticket_superseded" | "access_revoked" | "shutdown" | "link_offer_fallback"
  | "link_notice_rejected" | "link_notice_uncertain" | "link_offer_withdrawn" | "profile_refreshed"

export interface SlackEventTelemetry {
  eventType?: string
  subtype?: string
  eventId?: string
  retryNum?: number
  teamId?: string
  channel?: string
  ts?: string
  installation?: string
}

function matches(value: unknown, pattern: RegExp) {
  return typeof value === "string" && pattern.test(value) ? value : undefined
}

function oneOf(value: unknown, values: string[]) {
  return typeof value === "string" && values.includes(value) ? value : undefined
}

export function slackRouting(event: SlackEventTelemetry, scopeKey: string, threadTsPresent: boolean, sessionId: string, created: boolean) {
  console.info(JSON.stringify({
    message: "Slack session routing",
    "slack.event.id": matches(event.eventId, /^Ev[A-Z0-9-]{1,40}$/),
    "slack.installation.id": matches(event.installation, /^[a-f0-9-]{36}$/),
    "slack.message.ts": matches(event.ts, /^\d{1,16}\.\d{1,10}$/),
    "slack.routing.scope_key": matches(scopeKey, /^(?:bot-[a-f0-9-]+\/)?[CDG][A-Z0-9]{1,30}(?:(?::|\/)\d{1,16}\.\d{1,10}|\/dm)?$/),
    "slack.routing.thread_ts_present": threadTsPresent,
    "slack.routing.session": created ? "new" : "existing",
    "moyai.session_id": sessionId,
  }))
}

export function slackPostDelivered(channel: string, ts: string | undefined, body: string, hasSessionLink: boolean, hasBlocks: boolean) {
  const visibleLength = body.replace(/\p{Cf}/gu, "").trim().length
  console.info(JSON.stringify({
    message: "Slack post delivered",
    "slack.channel.id": matches(channel, /^[CDG][A-Z0-9]{1,30}$/),
    "slack.message.ts": matches(ts, /^\d{1,16}\.\d{1,10}$/),
    "slack.post.body_length": body.length,
    "slack.post.visible_text_length": visibleLength,
    "slack.post.is_empty": visibleLength === 0,
    "slack.post.has_session_link": hasSessionLink,
    "slack.post.has_blocks": hasBlocks,
  }))
}

export function slackApprovalPostResult(
  approvalId: string,
  method: "chat.postMessage" | "chat.postEphemeral",
  result: { outcome: "accepted" } | { outcome: "failed", error: unknown },
) {
  const error = result.outcome === "failed" ? result.error : undefined
  const log = JSON.stringify({
    message: "Slack approval post result",
    "moyai.approval_id": approvalId,
    "slack.post.method": method,
    "slack.post.outcome": result.outcome,
    "error.type": result.outcome === "failed" ? errorClass(error) : undefined,
    "slack.api.error": error instanceof WebAPIPlatformError ? matches(error.data.error, /^[a-z0-9_]{1,80}$/) : undefined,
  })
  if (result.outcome === "failed") console.warn(log)
  else console.info(log)
}

function errorClass(error: unknown) {
  if (!(error instanceof Error)) return "NonError"
  return oneOf(error.constructor.name, [
    "Error", "TypeError", "RangeError", "SyntaxError", "AbortError", "TimeoutError", "WorkspaceError",
    "SignInRequired", "SessionBusy", "DatabaseError", "DrizzleQueryError", "WebAPIPlatformError",
    "WebAPIRateLimitedError", "WebAPIRequestError", "WebAPIHTTPError",
  ]) ?? "Error"
}

export function slackDecision(
  event: SlackEventTelemetry, disposition: Disposition, reason: SlackReason,
  detail?: { error?: unknown; runId?: string; sessionId?: string },
) {
  const fields = {
    "slack.disposition": disposition,
    "slack.reason": reason,
    "slack.event.type": oneOf(event.eventType, ["app_mention", "message", "agent_session_stopped", "reaction_added", "reaction_removed",
      "app_rate_limited", "url_verification", "app_uninstalled", "tokens_revoked"]),
    "slack.event.subtype": oneOf(event.subtype, ["bot_message", "file_share", "thread_broadcast", "message_changed",
      "message_deleted", "message_replied", "channel_join", "channel_leave"]),
    "slack.event.id": matches(event.eventId, /^Ev[A-Z0-9]{1,30}$/),
    "slack.retry_num": event.retryNum,
    "slack.team.id": matches(event.teamId, /^T[A-Z0-9]{1,30}$/),
    "slack.channel.id": matches(event.channel, /^[CDG][A-Z0-9]{1,30}$/),
    "slack.message.ts": matches(event.ts, /^\d{1,16}\.\d{1,10}$/),
    "slack.installation.id": matches(event.installation, /^[a-f0-9-]{36}$/),
    "moyai.run_id": detail?.runId,
    "moyai.session_id": detail?.sessionId,
    "error.type": detail && "error" in detail ? errorClass(detail.error) : undefined,
  }
  const attributes: Attributes = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))
  const span = getTracer().startSpan("moyai.slack.inbox.decision", { attributes })
  if (disposition === "failed") span.setStatus({ code: SpanStatusCode.ERROR })
  span.end()
  const log = JSON.stringify({ message: "Slack inbox decision", ...attributes })
  if (disposition === "failed") console.warn(log)
  else console.info(log)
}
