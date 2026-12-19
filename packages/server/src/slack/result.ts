import { WebAPIPlatformError, WebAPIRateLimitedError } from "@slack/web-api"
import { toolErrorContent, type SlackToolErrorClass } from "@moyai/shared"
import { WorkspaceAccessRevoked, WorkspaceError } from "../workspace/messages.js"
import { DeliveryError } from "./delivery.js"

function errorClass(error: unknown): SlackToolErrorClass {
  if (error instanceof DeliveryError) return error.statusCode === 409 ? "slack.delivery_unconfirmed" : "slack.delivery_rejected"
  if (error instanceof WebAPIRateLimitedError) return "slack.rate_limited"
  if (error instanceof WorkspaceAccessRevoked) return "slack.access_denied"
  if (error instanceof WorkspaceError) {
    return error.statusCode === 403 ? "slack.access_denied" : error.statusCode < 500 ? "slack.request_rejected" : "slack.unavailable"
  }
  if (error instanceof WebAPIPlatformError) {
    switch (error.data.error) {
      case "missing_scope": return "slack.missing_scope"
      case "channel_not_found":
      case "thread_not_found":
      case "not_in_channel":
      case "no_permission":
      case "restricted_action": return "slack.access_denied"
    }
  }
  return "slack.unavailable"
}

export async function result(action: () => Promise<unknown>) {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await action()) }] }
  } catch (error) {
    const text = error instanceof WorkspaceError ? error.message
      : error instanceof WebAPIRateLimitedError
        ? `Slack is rate limiting requests. Try again in ${error.retryAfter} seconds.`
        : error instanceof WebAPIPlatformError && error.data.error === "missing_scope"
          ? "Ask an admin to update the Slack app permissions in Settings and reinstall it."
          : "Slack is unavailable. Check the app’s permissions and channel membership."
    return { isError: true, content: [toolErrorContent(errorClass(error), text)] }
  }
}
