import type { TeamsTokenClient } from "./auth.js"

/** A Bot Connector response. `status` drives the deliver-once retry policy. */
export class TeamsApiError extends Error {
  constructor(readonly status: number, action: string) {
    super(`Microsoft Teams returned ${status} while trying to ${action}.`)
  }
}

type Fetch = typeof fetch

// Only Microsoft's connector hosts may receive the bot token.
const trustedHosts = [/\.botframework\.com$/, /\.trafficmanager\.net$/, /\.teams\.microsoft\.com$/, /\.botframework\.azure\.us$/]

export function trustedServiceUrl(value: string | undefined): string | undefined {
  if (!value) return
  try {
    const url = new URL(value)
    if (url.protocol !== "https:" || url.username || url.password) return
    if (!trustedHosts.some(host => host.test(url.hostname))) return
    return url.origin + url.pathname.replace(/\/+$/, "")
  } catch {
    return undefined
  }
}

/** Minimal Bot Connector REST client: send, update and typing. */
export class TeamsConnector {
  constructor(private readonly tokens: Pick<TeamsTokenClient, "token">, private readonly fetcher: Fetch = fetch) {}

  async send(serviceUrl: string, conversationId: string, activity: object): Promise<string | undefined> {
    const response = await this.request("POST", serviceUrl, conversationId, undefined, activity, "send a message")
    const body = await response.json().catch(() => ({})) as { id?: unknown }
    return typeof body.id === "string" ? body.id : undefined
  }

  async update(serviceUrl: string, conversationId: string, activityId: string, activity: object) {
    await this.request("PUT", serviceUrl, conversationId, activityId, activity, "update a message")
  }

  async typing(serviceUrl: string, conversationId: string) {
    await this.request("POST", serviceUrl, conversationId, undefined, { type: "typing" }, "show typing")
  }

  private async request(method: string, serviceUrl: string, conversationId: string, activityId: string | undefined, body: object, action: string) {
    const base = trustedServiceUrl(serviceUrl)
    if (!base) throw new TeamsApiError(400, action)
    const path = `/v3/conversations/${encodeURIComponent(conversationId)}/activities${activityId ? `/${encodeURIComponent(activityId)}` : ""}`
    const response = await this.fetcher(base + path, {
      method,
      headers: { authorization: `Bearer ${await this.tokens.token()}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new TeamsApiError(response.status, action)
    return response
  }
}
