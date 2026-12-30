import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { SignInRequired, type AccountScope, type DelegatedGatewayLogin } from "../gateway/login.js"
import { gatewayBearerExpiry } from "../gateway/errors.js"
import { gatewayRoot, signInEndpoint } from "../gateway/url.js"
import { isDirectProvider } from "../gateway/identity.js"
import { withUpstreamRequest, type UpstreamRequestHook } from "../gateway/upstream.js"
import type { AuthUser } from "./auth.js"
import { AccountError, directoryId, findDirectoryUser } from "./accounts.js"
import type { GatewaySettings } from "../gateway/settings.js"
import { InferenceKeys } from "../gateway/inference-keys.js"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// Exact inference routes that take the user's own login directly, so gateways that
// do not let users create keys keep working. New endpoints do not belong here:
// every other route uses a key that LiteLLM limits to inference.
const identityRoutes = new Set([
  "/v1/models", "/v1/chat/completions", "/v1/responses", "/v1/messages", "/v1/embeddings",
  "/v1/images/generations", "/v1/images/edits", "/v1/audio/transcriptions",
])

export class GatewayCredentialRejected extends Error {}

export interface LoginProvider {
  startPath: string
  callbackPath: string
  current(): Promise<DelegatedGatewayLogin | null>
  /** Browser-facing gateway UI root, when the identity provider knows one that differs from the API URL. */
  gatewayUiRoot?(): string | undefined
}

/**
 * Routes sign-in to the active identity provider and gateway calls to the account
 * that started them. Password accounts have no identity provider token, so their
 * gateway calls use the deployment's LiteLLM key when one is configured.
 */
export class AccountLogin implements DelegatedGatewayLogin {
  readonly publicUrl: string
  readonly sessionCookie: string
  readonly startPath: string
  readonly callbackPath: string
  readonly skillsHubUrl?: string
  readonly mcpDashboardUrl?: string
  readonly mcpConnectUrl?: string
  private readonly key: Buffer
  private readonly inferenceKeys = new InferenceKeys()
  private readonly gatewayRoot?: string

  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
    private readonly provider: LoginProvider,
    private readonly gateway?: GatewaySettings,
  ) {
    this.publicUrl = signInEndpoint(config.publicUrl, "MOYAI_PUBLIC_URL")
    this.sessionCookie = this.publicUrl.startsWith("https:") ? "__Host-moyai_session" : "moyai_session"
    this.startPath = provider.startPath
    this.callbackPath = provider.callbackPath
    this.key = Buffer.from(hkdfSync("sha256", config.sessionSecret, "moyai-accounts-v1", "run-capability", 32))
    if (config.litellmApiUrl) {
      this.gatewayRoot = gatewayRoot(config.litellmApiUrl, "LITELLM_API_URL", { allowHttp: true })
      this.skillsHubUrl = `${this.gatewayRoot}/ui/skills`
      this.mcpDashboardUrl = `${this.gatewayRoot}/ui/mcp-servers`
      this.mcpConnectUrl = `${this.gatewayRoot}/ui/connect`
    }
  }

  // The identity provider's browser-facing issuer can differ from the API URL and change after registration.
  get gatewayUiRoot(): string | undefined {
    return this.provider.gatewayUiRoot?.() ?? this.gatewayRoot
  }

  private async login(): Promise<DelegatedGatewayLogin> {
    const login = await this.provider.current()
    if (!login) throw new SignInRequired("Single sign-on is not configured.")
    return login
  }

  async begin() { return (await this.login()).begin() }
  async finish(cookie: string | undefined, state: unknown, code: unknown, previousSession?: string) {
    return (await this.login()).finish(cookie, state, code, previousSession)
  }
  async identify(cookie?: string) { return (await this.login()).identify(cookie) }

  async logout(cookie?: string, exceptSession?: string) {
    await (await this.provider.current())?.logout(cookie, exceptSession)
  }

  async revokeGrant(cookie: string) {
    await (await this.provider.current())?.revokeGrant(cookie)
  }

  seal(purpose: string, value: object): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv("aes-256-gcm", this.key, iv)
    cipher.setAAD(Buffer.from(purpose))
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url")
  }

  open<T>(purpose: string, sealed?: string | null): T | null {
    if (!sealed) return null
    try {
      const data = Buffer.from(sealed, "base64url")
      const decipher = createDecipheriv("aes-256-gcm", this.key, data.subarray(0, 12))
      decipher.setAAD(Buffer.from(purpose))
      decipher.setAuthTag(data.subarray(12, 28))
      return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString()) as T
    } catch {
      return null
    }
  }

  readonly senderLogin: Pick<DelegatedGatewayLogin, "account" | "hasActiveGrant" | "grantStatus" | "accountForSubject"> = {
    account: (userId, revision, scope) => this.account(userId, revision, scope, "sender"),
    hasActiveGrant: (userId, revision, scope) => this.hasActiveGrant(userId, revision, scope, "sender"),
    grantStatus: async (userId) => (await this.provider.current())?.grantStatus?.(userId),
    accountForSubject: async (subject) => {
      const account = await (await this.provider.current())?.accountForSubject?.(subject)
      if (account) await this.assertActive(account.user)
      return account
    },
  }

  async account(userId: string, expectedRevision?: string, providerScope?: AccountScope, scope: "account" | "sender" = "account") {
    const local = await this.passwordAccount(userId, expectedRevision, scope)
    if (local) return local
    const account = await (await this.login()).account(userId, expectedRevision, providerScope)
    await this.assertActive(account.user)
    return account
  }

  async hasActiveGrant(userId: string, expectedRevision?: string, providerScope?: "sender" | "binding", scope: "request" | "sender" = "request"): Promise<boolean> {
    try {
      if (await this.passwordAccount(userId, expectedRevision, scope)) return true
    } catch (error) {
      if (error instanceof SignInRequired) return false
      throw error
    }
    const login = await this.provider.current()
    return Boolean(login && await login.hasActiveGrant(userId, expectedRevision, providerScope))
  }

  async gatewayUserMatcher(user: AuthUser) {
    // A configured gateway credential is shared or a pasted key, so the hub cannot tell its users apart.
    if (await this.gateway?.current()) return undefined
    return (await this.provider.current())?.gatewayUserMatcher?.(user)
  }

  async resolveRunRevision(userId: string, runRevision: string) {
    const login = await this.login()
    if (!login.resolveRunRevision) throw new SignInRequired()
    return login.resolveRunRevision(userId, runRevision)
  }

  async sharedMcpDiscoveryScope(userId: string, revision: string): Promise<string | undefined> {
    // Only replay regular request paths whose credentials can be verified
    // locally. Personal keys and token-exchange connectors go upstream.
    if (!revision) return
    const connection = await this.gateway?.current()
    if (this.gateway && (connection?.method !== "service-account" || !connection.token)) return
    const password = await this.passwordAccount(userId, revision, "request", connection)
    if (!password) {
      const identity = await (await this.provider.current())?.freshRequestIdentity?.(userId, revision)
      if (!identity) return
      await this.assertActive(identity)
    } else if (!connection && (!this.gatewayRoot || !this.config.litellmApiKey)) {
      return
    }
    return connection?.revision ?? ""
  }

  async request(userId: string, path: string, init: RequestInit = {}, revision?: string, onUpstreamRequest?: UpstreamRequestHook): Promise<Response> {
    // Validate and dispatch against one gateway snapshot, even if the admin
    // switches authentication methods while the account is being loaded.
    const gateway = this.gateway
    const connection = await gateway?.current()
    const password = await this.passwordAccount(userId, revision, "request", connection)
    if (gateway) {
      if (!connection) throw Object.assign(new Error("An administrator has not configured the AI gateway."), { statusCode: 503 })
      const request = async (destination = connection) => {
        let finish: (() => void) | undefined
        try {
          return await gateway.request(destination, path, init, onUpstreamRequest && (() => {
            const attempt = onUpstreamRequest()
            if (!attempt || attempt instanceof AbortSignal) return attempt
            finish = attempt.finish
            return attempt.signal
          }))
        } finally {
          finish?.()
        }
      }
      if (connection.method === "personal-key") {
        if (!password) throw new AccountError("Sign in with your password to use personal virtual keys.", 403)
        const personal = await gateway.personal(userId, connection)
        if (!personal) throw new AccountError("Connect your virtual key in Settings → Personal credentials.", 403)
        if (!password.revision.endsWith(":" + personal.revision)) throw new SignInRequired()
        const response = await request({ ...connection, token: personal.token })
        if (response.status === 401) {
          await response.body?.cancel()
          throw new AccountError("Gateway access denied. Check your virtual key and its route permissions in Settings → Personal credentials.", 403)
        }
        return response
      }
      if (isDirectProvider(connection.url)) {
        const headers = new Headers(init.headers)
        headers.delete("x-litellm-tags")
        if (headers.get("user-agent") === "Moyai") headers.delete("user-agent")
        init = { ...init, headers }
      }
      if (connection.method === "service-account") {
        if (!password) {
          const login = await this.login()
          await this.assertActive((await login.account(userId, revision)).user)
        }
        return this.configuredGatewayResponse(path, request())
      }
      if (password && connection.original && connection.token) {
        return this.configuredGatewayResponse(path, request())
      }
      if (password) {
        throw new AccountError("Sign in with single sign-on to use your team's models.", 403)
      }
    }
    if (!password) {
      const login = await this.login()
      await this.assertActive((await login.account(userId, revision)).user)
      return login.request(userId, path, init, revision, onUpstreamRequest)
    }
    if (!this.gatewayRoot || !this.config.litellmApiKey) {
      throw Object.assign(new Error("This deployment has no LiteLLM key for password accounts. Sign in with single sign-on to use your team's models."), { statusCode: 503 })
    }
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${this.config.litellmApiKey}`)
    return this.configuredGatewayResponse(path,
      withUpstreamRequest(signal => fetch(this.gatewayRoot + path, { ...init, headers, signal, redirect: "error" }), init.signal, onUpstreamRequest))
  }

  private async configuredGatewayResponse(path: string, pending: Promise<Response>): Promise<Response> {
    const response = await pending
    if (path === "/mcp" && await gatewayBearerExpiry(response)) {
      void response.body?.cancel().catch(() => {})
      throw new GatewayCredentialRejected("LiteLLM rejected the configured gateway credential.")
    }
    return response
  }

  async connectorRequest(userId: string, path: string, init: RequestInit, revision?: string) {
    const connection = await this.gateway?.current()
    if (this.gateway && connection?.method === "personal-key") {
      const password = await this.passwordAccount(userId, revision)
      if (!password) throw new AccountError("Sign in with your password to use personal virtual keys.", 403)
      return this.request(userId, path, init, password.revision)
    }
    if (this.gateway && connection?.method !== "token-exchange") {
      throw new AccountError("Connect a personal gateway account to manage resources.", 403)
    }
    return this.exchange(userId, path, init, revision)
  }

  /** Sends a request with the signed-in user's own identity provider credential. Never uses a stored gateway credential. */
  async exchange(userId: string, path: string, init: RequestInit = {}, revision?: string): Promise<Response> {
    const { login } = await this.exchangeAccount(userId, revision)
    return login.request(userId, path, init, revision)
  }

  private async exchangeAccount(userId: string, revision?: string) {
    if ((await this.gateway?.current())?.method === "personal-key") {
      throw new AccountError("Use your personal virtual key for this gateway.", 403)
    }
    if (await this.passwordAccount(userId)) {
      throw new AccountError("Sign in with single sign-on to test token exchange.", 403)
    }
    const login = await this.login()
    const account = await login.account(userId, revision)
    await this.assertActive(account.user)
    return { login, ...account }
  }

  /** Sends a script's request with a credential that LiteLLM itself keeps off its management routes. */
  async scriptRequest(userId: string, path: string, init: RequestInit, revision?: string, onUpstreamRequest?: UpstreamRequestHook): Promise<Response> {
    // Checked on every request, so a key is reused only while its exact sign-in and team are active.
    const { login, user, revision: current } = await this.exchangeAccount(userId, revision)
    if (identityRoutes.has(path.split("?", 1)[0]) || await login.routeLimited?.(userId, revision)) {
      return login.request(userId, path, init, revision, onUpstreamRequest)
    }
    const connection = await this.gateway?.current()
    const root = connection?.url ?? this.gatewayRoot
    if (!root) throw new Error("LiteLLM gateway forwarding is not configured")
    const owner = JSON.stringify([root, userId, current, user.teamId])
    const pending = this.inferenceKeys.get(owner, user.teamId ?? null, (target, request) => this.exchange(userId, target, request, current))
    const key = await pending
    init.signal?.throwIfAborted()
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${key}`)
    const response = await withUpstreamRequest(signal => fetch(root + path, { ...init, headers, signal, redirect: "error" }),
      init.signal, onUpstreamRequest)
    // The key may have been deleted in LiteLLM. The next request gets a new one.
    if (response.status === 401) this.inferenceKeys.forget(owner, pending)
    return response
  }

  private async assertActive(identity: AuthUser) {
    if ((await findDirectoryUser(this.store, directoryId(identity)))?.disabled) throw new SignInRequired("Your Moyai account is disabled.")
  }

  private async passwordAccount(
    userId: string, expectedRevision?: string, scope: "request" | "account" | "sender" = "request",
    snapshot?: Awaited<ReturnType<GatewaySettings["current"]>>,
  ) {
    const user = await this.store.getUser(userId)
    if (!user?.passwordHash) return null
    const accountRevision = `password:${user.sessionEpoch}:${user.teamId ?? ""}`
    const connection = scope === "sender" ? undefined : snapshot !== undefined ? snapshot : await this.gateway?.current()
    const personal = connection?.method === "personal-key" ? await this.gateway?.personal(userId, connection) : null
    const gatewayRevision = personal ? connection!.revision + ":" + personal.revision : connection?.revision
    const revision = gatewayRevision ? `${accountRevision}:${gatewayRevision}` : accountRevision
    const legacy = connection?.method !== "personal-key" && scope !== "request" && expectedRevision?.startsWith(`${accountRevision}:`) && UUID.test(expectedRevision.slice(accountRevision.length + 1))
    if (user.disabled || (expectedRevision && expectedRevision !== revision && !legacy && !(scope === "account" && expectedRevision === accountRevision))) {
      throw new SignInRequired("Sign in to Moyai again.")
    }
    return { user: { id: user.id, email: user.email, name: user.name, role: user.role, teamId: user.teamId }, revision }
  }
}
