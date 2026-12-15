import { createHash, randomBytes } from "node:crypto"
import { z } from "zod"
import { GitHubAccessError, type GitHubCredentials, type OAuthClient } from "./github-settings.js"

const Token = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive().optional(),
  refresh_token: z.string().min(1).optional(),
})
interface UserToken {
  revision: string
  login: string
  accessToken: string
  refreshToken?: string
  expires?: number
}
interface Flow {
  state: string
  verifier: string
  expires: number
  revision: string
  test?: OAuthClient
}
const random = () => randomBytes(32).toString("base64url")
const keyFor = (userId: string) => `github:user:${userId}`

export class GitHubOAuth {
  constructor(
    private readonly credentials: GitHubCredentials,
    private readonly fetcher: typeof fetch,
    private readonly now: () => number,
  ) {}

  async begin(userId: string, test?: OAuthClient) {
    const { revision, settings } = await this.credentials.current()
    const client = test ?? settings
    if (client.mode !== "oauth") throw new GitHubAccessError("GitHub OAuth is not enabled.", 400)
    const state = random()
    const verifier = random()
    const params = new URLSearchParams({
      client_id: client.clientId, redirect_uri: this.credentials.callbackUrl, state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    })
    if (client.clientType === "oauth_app") params.set("scope", "repo read:org")
    // An admin test uses a short-lived encrypted cookie and never replaces a user's connection.
    const flow = this.credentials.values.seal(`flow:${userId}`, { revision, state, verifier, expires: this.now() + 600_000, test })
    return { flow, url: `https://github.com/login/oauth/authorize?${params}` }
  }

  private async exchange(client: OAuthClient, params: Record<string, string>) {
    let response: Response
    try {
      response = await this.fetcher("https://github.com/login/oauth/access_token", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { accept: "application/json", "content-type": "application/json", "user-agent": "Moyai" },
        body: JSON.stringify({ ...params, client_id: client.clientId, client_secret: client.clientSecret }),
      })
    } catch {
      throw new GitHubAccessError("Could not reach GitHub for authorization. Try again shortly.")
    }
    const body = await response.json().catch(() => null)
    const error = z.object({ error: z.string() }).safeParse(body)
    if (error.success && ["bad_refresh_token", "invalid_grant"].includes(error.data.error)) return null
    const result = Token.safeParse(body)
    if (!response.ok || !result.success) throw new GitHubAccessError("GitHub authorization failed. Check the client credentials and callback URL.")
    const token = result.data
    return {
      accessToken: token.access_token, refreshToken: token.refresh_token,
      expires: token.expires_in ? this.now() + token.expires_in * 1000 : undefined,
    }
  }

  async finish(userId: string, cookie: string | undefined, query: unknown, admin: boolean) {
    const flow = this.credentials.values.open<Flow>(`flow:${userId}`, cookie)
    const result = z.object({ code: z.string().min(1).max(4096), state: z.string() }).safeParse(query)
    const { settings, revision } = await this.credentials.current()
    if (!flow || !result.success || result.data.state !== flow.state || flow.expires <= this.now()
      || flow.revision !== revision || (flow.test && !admin)) {
      throw new GitHubAccessError("Invalid or expired GitHub authorization. Try connecting again.", 400)
    }
    const client = flow.test ?? settings
    if (client.mode !== "oauth") throw new GitHubAccessError("GitHub OAuth is disabled.", 400)
    const token = await this.exchange(client, {
      code: result.data.code, code_verifier: flow.verifier, redirect_uri: this.credentials.callbackUrl,
    })
    if (!token) throw new GitHubAccessError("Please reconnect GitHub.", 400)
    const response = await this.fetcher("https://api.github.com/user", {
      headers: { authorization: `Bearer ${token.accessToken}`, "user-agent": "Moyai" },
      redirect: "error", signal: AbortSignal.timeout(10_000),
    })
    const user = z.object({ login: z.string().min(1) }).safeParse(await response.json().catch(() => null))
    if (!response.ok || !user.success) throw new GitHubAccessError("Could not verify your GitHub account.")
    if (flow.test) return "tested"
    const key = keyFor(userId)
    await this.credentials.store.updateGatewayGrant(key, async () =>
      this.credentials.values.seal(key, { ...token, revision, login: user.data.login }))
    return "connected"
  }

  async get(userId: string | undefined, client: OAuthClient, revision: string): Promise<UserToken | null> {
    if (!userId) return null
    const key = keyFor(userId)
    const { store, values } = this.credentials
    const current = values.open<UserToken>(key, await store.getGatewayGrant(key))
    if (current?.revision !== revision) return null
    if (!current.expires || current.expires > this.now() + 60_000) return current
    // A refresh token may be used once. Recheck under the grant lock across replicas.
    let refreshed: UserToken | null = null
    await store.updateGatewayGrant(key, async raw => {
      const saved = values.open<UserToken>(key, raw)
      if (saved?.revision !== revision) return raw
      if (!saved.expires || saved.expires > this.now() + 60_000) {
        refreshed = saved
        return raw
      }
      if (!saved.refreshToken) return null
      const token = await this.exchange(client, { grant_type: "refresh_token", refresh_token: saved.refreshToken })
      if (!token) return null
      refreshed = { ...saved, ...token }
      return values.seal(key, refreshed)
    })
    return refreshed
  }

  async disconnect(userId: string, rejectedToken?: string) {
    const key = keyFor(userId)
    await this.credentials.store.updateGatewayGrant(key, async raw => {
      if (rejectedToken && this.credentials.values.open<UserToken>(key, raw)?.accessToken !== rejectedToken) return raw
      return null
    })
  }
}
