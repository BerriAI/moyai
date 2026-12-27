import { WebAPIPlatformError, WebAPIRateLimitedError } from "@slack/web-api"
import { toolErrorContent, type SlackToolErrorClass } from "@moyai/shared"
import { WorkspaceAccessRevoked, WorkspaceError } from "../workspace/messages.js"
import { DeliveryError } from "./delivery.js"
import { SlackAccessDenied, type SlackMembershipGap } from "./denial.js"
import { slackAccessErrors, SlackInstallationError } from "./errors.js"

type Cause = { errorClass: SlackToolErrorClass; guidance: string }

const notInChannel: Cause = {
  errorClass: "slack.not_in_channel",
  guidance: "The Slack app isn’t in that channel. Ask someone there to add it with /invite, then retry, or pick a channel from list_channels.",
}
const gaps: Record<SlackMembershipGap, Cause> = {
  not_in_channel: notInChannel,
  requester_not_in_channel: {
    errorClass: "slack.requester_not_in_channel",
    guidance: "Someone this turn acts for isn’t a member of that channel. Ask them to join it, then retry, or pick a channel from list_channels.",
  },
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
    guidance: "Slack can’t find that channel for this app. Check the ID with list_channels; if the channel is private, ask a member to /invite the app.",
  }],
  ["thread_not_found", {
    errorClass: "slack.thread_not_found",
    guidance: "No thread has that timestamp in this channel. Use a thread root threadTs from search_messages or read_channel_history.",
  }],
  ...["account_inactive", "invalid_auth", "not_authed", "token_expired", "token_revoked"]
    .map(code => [code, reconnect] as const),
  ...["access_denied", "ekm_access_denied", "no_permission", "not_allowed_token_type", "org_login_required",
    "restricted_action", "team_access_not_granted"].map(code => [code, restricted] as const),
])
const unavailableRoom = "That conversation isn’t open to this turn: it may be archived, shared outside the workspace, or not a channel. Pick a channel from list_channels."

function cause(error: unknown): Cause | undefined {
  if (error instanceof WebAPIPlatformError) return platformCauses.get(error.data.error)
  if (!(error instanceof SlackAccessDenied)) return
  if (error.gap) return gaps[error.gap]
  if (error.reason === "channel_access_denied") return { errorClass: "slack.access_denied", guidance: unavailableRoom }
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
