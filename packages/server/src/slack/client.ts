import { WebClient } from "@slack/web-api"

export const slackTimeout = 10_000

// The inbox and installation claims own retries, including ambiguous writes.
export function slackClient(token?: string, timeout = slackTimeout) {
  return new WebClient(token, { timeout, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true })
}
