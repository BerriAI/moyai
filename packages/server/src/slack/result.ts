import { WebAPIPlatformError, WebAPIRateLimitedError } from "@slack/web-api"
import { WorkspaceError } from "../workspace/messages.js"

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
    return { isError: true, content: [{ type: "text" as const, text }] }
  }
}
