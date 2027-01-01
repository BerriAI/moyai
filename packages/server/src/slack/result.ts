import { WebAPIPlatformError, WebAPIRateLimitedError } from "@slack/web-api"
import { trace } from "@opentelemetry/api"
import { toolErrorContent, type SlackToolErrorClass } from "@moyai/shared"
import { WorkspaceAccessRevoked, WorkspaceError } from "../workspace/messages.js"
import { DeliveryError } from "./delivery.js"
import { SlackAccessDenied, type SlackRoomDenial } from "./denial.js"
import { slackAccessErrors, SlackInstallationError } from "./errors.js"

type Cause = { errorClass: SlackToolErrorClass; guidance: string }

const notInChannel: Cause = {
  errorClass: "slack.not_in_channel",
  guidance: "The Slack app isn’t in that channel. Ask someone there to add it with /invite, then retry, or use another channel.",
}
const unavailable = (guidance: string): Cause => ({ errorClass: "slack.access_denied", guidance })
const rooms: Record<SlackRoomDenial, Cause> = {
  not_in_channel: notInChannel,
  bot_not_in_channel: {
    errorClass: "slack.not_in_channel",
    guidance: "This bot’s Slack app isn’t in that channel. Ask its owner to add it, then retry.",
  },
  requester_not_in_channel: {
    errorClass: "slack.requester_not_in_channel",
    guidance: "Someone this turn acts for isn’t a member of that channel. Ask them to join it, then retry, or use another channel.",
  },
  unsupported_room: unavailable("That conversation can’t be used here: it is archived or isn’t a channel. Use an active channel."),
  restricted_room: unavailable("From this conversation, only public channels that aren’t shared outside the workspace can be reached. Use one of those; inviting the app won’t help."),
  shared_origin: unavailable("This conversation is shared outside the workspace, so other channels can’t be reached from it. Stay in this conversation."),
  bot_app_missing: unavailable("This bot’s Slack app isn’t connected. Ask its owner to set it up; retrying won’t help until then."),
}

export function channelMembershipReason(error: unknown) {
  const reason = error instanceof WebAPIPlatformError ? error.data.error
    : error instanceof SlackAccessDenied ? error.room ?? error.reason : undefined
  if (reason === "not_in_channel" || reason === "bot_not_in_channel") return reason
}

export function channelMembershipRequired(channel: string, reason: "not_in_channel" | "bot_not_in_channel", cached: boolean) {
  trace.getActiveSpan()?.setAttributes({
    "moyai.slack.channel_denial_reason": reason,
    "moyai.slack.channel_denial_cached": cached,
  })
  const invite = reason === "bot_not_in_channel"
    ? "This bot’s Slack app isn’t in that channel. Ask its owner to add it."
    : "The Slack app isn’t in that channel. Ask someone there to add it with /invite."
  return {
    outcome: "channel_membership_required", channel, reason, cached,
    message: `${invite} Do not retry reading this channel in this run. Use another channel if appropriate.`,
  }
}
const reconnect: Cause = {
  errorClass: "slack.access_denied",
  guidance: "Slack rejected the app’s credentials. Ask an admin to reconnect Slack in Settings; retrying won’t help until then.",
}
const restricted: Cause = {
  errorClass: "slack.access_denied",
  guidance: "Slack workspace permissions block this. Ask a Slack admin to allow the app; retrying won’t help until then.",
}
const platformCauses = new Map<string, Cause>([
  ["not_in_channel", notInChannel],
  ["channel_not_found", {
    errorClass: "slack.channel_not_found",
    guidance: "Slack can’t find that channel for this app. Check the channel ID; if the channel is private, ask a member to /invite the app.",
  }],
  ["thread_not_found", {
    errorClass: "slack.thread_not_found",
    guidance: "No thread has that timestamp in this channel. Use the timestamp of the thread’s root message as threadTs.",
  }],
  ...["account_inactive", "invalid_auth", "not_authed", "token_expired", "token_revoked"]
    .map(code => [code, reconnect] as const),
  ...["access_denied", "ekm_access_denied", "no_permission", "not_allowed_token_type", "org_login_required",
    "restricted_action", "team_access_not_granted"].map(code => [code, restricted] as const),
])
function cause(error: unknown): Cause | undefined {
  if (error instanceof WebAPIPlatformError) return platformCauses.get(error.data.error)
  if (!(error instanceof SlackAccessDenied)) return
  if (error.room) return rooms[error.room]
  if (error.reason === "bot_not_in_channel") return { errorClass: notInChannel.errorClass, guidance: error.message }
}

function errorClass(error: unknown): SlackToolErrorClass {
  if (error instanceof DeliveryError) return error.statusCode === 409 ? "slack.delivery_unconfirmed" : "slack.delivery_rejected"
  if (error instanceof WebAPIRateLimitedError) return "slack.rate_limited"
  if (error instanceof WorkspaceAccessRevoked || error instanceof SlackInstallationError) return "slack.access_denied"
  if (error instanceof WorkspaceError) {
    return error.statusCode === 403 ? "slack.access_denied" : error.statusCode < 500 ? "slack.request_rejected" : "slack.unavailable"
  }
  if (error instanceof WebAPIPlatformError) {
    if (error.data.error === "missing_scope") return "slack.missing_scope"
    if (slackAccessErrors.has(error.data.error)) return "slack.access_denied"
  }
  return "slack.unavailable"
}

export async function result(action: () => Promise<unknown>) {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await action()) }] }
  } catch (error) {
    const known = cause(error)
    const text = known ? known.guidance
      : error instanceof WorkspaceError ? error.message
      : error instanceof WebAPIRateLimitedError
        ? `Slack is rate limiting requests. Try again in ${error.retryAfter} seconds.`
        : error instanceof WebAPIPlatformError && error.data.error === "missing_scope"
          ? "Ask an admin to update the Slack app permissions in Settings and reinstall it."
          : "Slack is unavailable. Check the app’s permissions and channel membership."
    return { isError: true, content: [toolErrorContent(known?.errorClass ?? errorClass(error), text)] }
  }
}
