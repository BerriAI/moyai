// Linear's OAuth and GraphQL endpoints, as used by the Moyai agent app.
// See https://linear.app/developers/oauth-2-0-authentication and
// https://linear.app/developers/agent-interaction.

export interface LinearAppConfig {
  clientId: string
  clientSecret: string
  /** Signing secret of the OAuth app's webhook. */
  webhookSecret: string
}

export interface LinearTokens {
  accessToken: string
  refreshToken?: string
  /** Epoch milliseconds. */
  expiresAt?: number
}

export interface LinearViewer {
  appUserId: string
  organizationId: string
  organizationName: string
}

export type LinearActivityContent =
  | { type: "thought" | "elicitation" | "response" | "error"; body: string }
  | { type: "action"; action: string; parameter: string; result?: string }

export class LinearApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
  }
}

const AUTHORIZE_URL = "https://linear.app/oauth/authorize"
const TOKEN_URL = "https://api.linear.app/oauth/token"
const REVOKE_URL = "https://api.linear.app/oauth/revoke"
const GRAPHQL_URL = "https://api.linear.app/graphql"
/** Agents need to be assignable (delegated) and mentionable. These scopes require actor=app. */
export const LINEAR_SCOPES = ["read", "write", "app:assignable", "app:mentionable"]

type Fetch = typeof fetch

export class LinearApi {
  constructor(private readonly app: LinearAppConfig, private readonly fetchImpl: Fetch = fetch) {}

  authorizeUrl(redirectUri: string, state: string) {
    const url = new URL(AUTHORIZE_URL)
    url.search = new URLSearchParams({
      client_id: this.app.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: LINEAR_SCOPES.join(","),
      // Install as the app's own user so it can be delegated issues and @mentioned.
      actor: "app",
      prompt: "consent",
      state,
    }).toString()
    return url.toString()
  }

  exchangeCode(code: string, redirectUri: string) {
    return this.token({ grant_type: "authorization_code", code, redirect_uri: redirectUri })
  }

  refresh(refreshToken: string) {
    return this.token({ grant_type: "refresh_token", refresh_token: refreshToken })
  }

  async revoke(token: string) {
    await this.fetchImpl(REVOKE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: this.basicAuth() },
      body: new URLSearchParams({ token }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined)
  }

  async viewer(accessToken: string): Promise<LinearViewer> {
    const data = await this.graphql<{ viewer: { id: string }; organization: { id: string; name: string } }>(
      accessToken, "query MoyaiViewer { viewer { id } organization { id name } }")
    return { appUserId: data.viewer.id, organizationId: data.organization.id, organizationName: data.organization.name }
  }

  /** The person's email in Linear, which they proved by signing in. Undefined for apps and deactivated people. */
  async userEmail(accessToken: string, userId: string): Promise<string | undefined> {
    const { user } = await this.graphql<{ user: { email?: string; active?: boolean; app?: boolean } | null }>(
      accessToken, "query MoyaiRequester($id: String!) { user(id: $id) { email active app } }", { id: userId })
    return user?.active && !user.app ? user.email : undefined
  }

  async createActivity(accessToken: string, agentSessionId: string, content: LinearActivityContent, ephemeral = false) {
    await this.graphql(accessToken,
      "mutation MoyaiActivity($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }",
      { input: { agentSessionId, content, ...(ephemeral && { ephemeral }) } })
  }

  async addExternalUrls(accessToken: string, agentSessionId: string, urls: { label: string; url: string }[]) {
    await this.graphql(accessToken,
      "mutation MoyaiSessionUrls($id: String!, $input: AgentSessionUpdateInput!) { agentSessionUpdate(id: $id, input: $input) { success } }",
      { id: agentSessionId, input: { addedExternalUrls: urls } })
  }

  async graphql<T = unknown>(accessToken: string, query: string, variables?: Record<string, unknown>): Promise<T> {
    const response = await this.fetchImpl(GRAPHQL_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(15_000),
    })
    const body = await response.json().catch(() => undefined) as { data?: T; errors?: { message?: string }[] } | undefined
    if (!response.ok || !body || body.errors?.length || body.data === undefined) {
      const message = body?.errors?.map(error => error.message).filter(Boolean).join("; ")
      throw new LinearApiError(message || `Linear API request failed (${response.status}).`, response.status)
    }
    return body.data
  }

  private basicAuth() {
    return `Basic ${Buffer.from(`${this.app.clientId}:${this.app.clientSecret}`).toString("base64")}`
  }

  private async token(params: Record<string, string>): Promise<LinearTokens> {
    const response = await this.fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: this.basicAuth() },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(15_000),
    })
    const body = await response.json().catch(() => undefined) as
      { access_token?: string; refresh_token?: string; expires_in?: number; error_description?: string; error?: string } | undefined
    if (!response.ok || !body?.access_token) {
      throw new LinearApiError(body?.error_description || body?.error || `Linear token request failed (${response.status}).`, response.status)
    }
    return {
      accessToken: body.access_token,
      ...(body.refresh_token && { refreshToken: body.refresh_token }),
      ...(typeof body.expires_in === "number" && { expiresAt: Date.now() + body.expires_in * 1000 }),
    }
  }
}
