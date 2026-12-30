import { createHash, randomBytes, randomUUID } from "node:crypto"
import { MCP_CLIENT_ID_CHARS, McpAuthorizationRequest, type McpConnection, type McpConsent } from "@moyai/shared"
import { z } from "zod"
import { DEFAULT_SESSION_SECRET, type AppConfig } from "../config.js"
import type { DirectoryUser, Store } from "../db/store.js"
import { SecretBox } from "../workspace/messages.js"
import { directoryId, findDirectoryUser } from "./accounts.js"
import { applicationOrigin, usesDirectory, type AuthUser } from "./auth.js"
import { resolveRolePermissions } from "./roles.js"

export const MCP_PATH = "/api/mcp"
export const ACCESS_SECONDS = 60 * 60
// Five callbacks of this length still seal into a client ID the authorization request accepts.
const REDIRECT_URI_CHARS = 400
const CODE_MS = 60_000
const IDLE_MS = 30 * 24 * 60 * 60_000
// However often a client refreshes, the person approves it again after this long.
const LIFETIME_MS = 90 * 24 * 60 * 60_000
// Two gateway replicas can refresh with the same token at once, and a response can get lost.
const ROTATION_GRACE_MS = 60_000

type Identity = Pick<AuthUser, "id" | "email" | "name" | "role" | "teamId" | "subject" | "emailVerified">
interface Client { name: string; redirectUris: string[]; id: string }
interface Grant {
  user: Identity
  /** The directory account that approved this. Deleting it, disabling it or changing its password ends the grant. */
  account?: string
  /** That account's directory team. On another team the grant is refused, and it works again once the person is back. */
  team?: string | null
  clientId: string
  clientName: string
  /** The browser sign-in this was approved from (its start time). Ends when that sign-in is rejected, or replaced by another. */
  signIn?: number
  /** Present until the client exchanges its authorization code. */
  code?: { redirectUri: string; challenge: string }
  /** Counts refresh-token rotations. A token from an earlier generation was already used. */
  generation: number
  rotatedAt: number
  /** The previous refresh token was retried in time but refused by a pause, so it still counts once the pause ends. */
  held?: boolean
  createdAt: number
  expiresAt: number
}
/** Names one grant. Codes and tokens are sealed references, so nothing usable is stored. */
interface Reference { owner: string; id: string; generation: number; expiresAt: number }
type TokenKind = "code" | "access" | "refresh"

export class McpOAuthError extends Error {
  readonly statusCode = 400
  constructor(readonly code: string, message: string) { super(message) }
}

const Registration = z.object({
  client_name: z.string().optional(),
  redirect_uris: z.array(z.string().max(REDIRECT_URI_CHARS)).min(1).max(5),
  // Whatever a client asks for, it is registered as a public client (RFC 7591, section 3.2.1).
  token_endpoint_auth_method: z.string().max(64).optional(),
})
const Exchange = z.object({
  code: z.string().max(4096), client_id: z.string().max(MCP_CLIENT_ID_CHARS), redirect_uri: z.string().max(2048),
  code_verifier: z.string().regex(/^[\w.~-]{43,128}$/),
})
const Refresh = z.object({ refresh_token: z.string().max(4096), client_id: z.string().max(MCP_CLIENT_ID_CHARS) })

const processSecret = randomBytes(32).toString("base64url")

/**
 * Tokens are never sealed with the built-in development secret, which is public. Without a private session
 * secret a proxy deployment uses its proxy secret, and anything else a secret that lasts until restart.
 */
function sealingSecret(config: AppConfig): string {
  if (config.sessionSecret !== DEFAULT_SESSION_SECRET && config.sessionSecret.length >= 32) return config.sessionSecret
  return config.authMode === "proxy" && config.authProxySecret ? config.authProxySecret : processSecret
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url")
/** The parts of a directory row an approval depends on. Nothing about how the person signs in. */
type Account = Pick<DirectoryUser, "id" | "createdAt" | "sessionEpoch" | "teamId" | "role">
const accountKey = (row: Account) => sha256(JSON.stringify([row.id, row.createdAt, row.sessionEpoch]))
/** The sign-in behind an approval cannot be read right now, or its person is on another team. Refused, not ended. */
const UNAVAILABLE = Symbol("unavailable")
/** Followed by the owner and the approval. `mcpApprovals` builds the same prefix for one account. */
const APPROVALS = "mcp-oauth:"
type SignInState = "ok" | "ended" | "unavailable"
const invalidGrant = () => new McpOAuthError("invalid_grant", "This sign-in expired or was already used. Connect again.")
// Tells a client to register again, for example after the session secret changed.
const invalidClient = () => new McpOAuthError("invalid_client", "This app isn’t registered with Moyai. Register it again.")

function loopback(value: string): URL | null {
  if (!URL.canParse(value)) return null
  const url = new URL(value)
  return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    && !url.username && !url.password && !url.hash ? url : null
}

/** Exact match, except that a local client may listen on another port each time (RFC 8252, section 7.3). */
function sameRedirect(registered: string, requested: string) {
  if (registered === requested) return true
  const [a, b] = [loopback(registered), loopback(requested)]
  return Boolean(a && b && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search)
}

/**
 * The OAuth authorization server for Moyai's MCP endpoint. A person approves each client in the browser,
 * and every token resolves to that person's current account and role.
 */
export class McpOAuth {
  readonly origin: string
  readonly resource: string
  private readonly box: SecretBox

  constructor(
    private readonly config: AppConfig, private readonly store: Store,
    /** Callbacks allowed besides loopback addresses, such as the AI gateway's. */
    private readonly callbacks: () => Promise<string[]>,
    private readonly now = Date.now,
    /** The stored single sign-on session behind an identity, when the deployment keeps one. */
    private readonly signIn?: (userId: string) => Promise<{ active: boolean; reason?: string; signedInAt?: number } | undefined>,
    /** Renews the stored single sign-on session when it is due, which is where the identity provider's rejection is recorded. */
    private readonly renew?: (user: Identity) => Promise<unknown>,
  ) {
    this.origin = applicationOrigin(config)
    this.resource = this.origin + MCP_PATH
    this.box = new SecretBox(sealingSecret(config), "moyai-mcp-oauth-v1")
  }

  /** Clients are public and carry their own sealed registration, so anonymous requests store nothing. */
  async register(body: unknown) {
    const parsed = Registration.safeParse(body)
    if (!parsed.success) {
      throw new McpOAuthError("invalid_client_metadata", `Register as a public client with one to five callbacks of at most ${REDIRECT_URI_CHARS} characters.`)
    }
    const redirectUris = parsed.data.redirect_uris
    for (const uri of redirectUris) await this.assertCallback(uri)
    const name = parsed.data.client_name?.replace(/[^\p{L}\p{N}\p{P}\p{S} ]/gu, "").trim().slice(0, 80) || "MCP client"
    const client: Client = { name, redirectUris, id: randomUUID() }
    return {
      client_id: this.box.seal("client", client), client_name: name, redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none",
    }
  }

  /** What the consent page shows. Fails instead of redirecting, so an unknown callback never receives anything. */
  async review(request: McpAuthorizationRequest): Promise<McpConsent> {
    const client = await this.client(request)
    return { clientName: client.name, redirectUri: request.redirect_uri }
  }

  async decide(user: AuthUser, request: McpAuthorizationRequest, approved: boolean): Promise<string> {
    const client = await this.client(request)
    const url = new URL(request.redirect_uri)
    if (request.state !== undefined) url.searchParams.set("state", request.state)
    if (!approved) {
      url.searchParams.set("error", "access_denied")
      return url.href
    }
    const { id, email, name, role, teamId, subject, emailVerified } = user
    const account = await this.account(user)
    if (account === null) throw new McpOAuthError("access_denied", "Your Moyai account is unavailable.")
    const owner = sha256(account?.id ?? directoryId(user))
    await this.removeExpired()
    const now = this.now()
    const ref: Reference = { owner, id: randomUUID(), generation: 0, expiresAt: now + CODE_MS }
    await this.save(ref, {
      user: { id, email, name, role, teamId, subject, emailVerified }, account: account && accountKey(account), team: account?.teamId,
      ...(await this.signedInAt(id)),
      clientId: client.id, clientName: client.name,
      code: { redirectUri: request.redirect_uri, challenge: request.code_challenge },
      generation: 0, rotatedAt: now, createdAt: now, expiresAt: ref.expiresAt,
    })
    url.searchParams.set("code", this.seal("code", ref))
    return url.href
  }

  async token(body: unknown) {
    const form = z.object({ grant_type: z.string(), resource: z.string().optional() }).passthrough().safeParse(body)
    if (!form.success) throw new McpOAuthError("invalid_request", "Expected a form with a grant type.")
    if (form.data.resource && form.data.resource !== this.resource) throw new McpOAuthError("invalid_target", "Unknown resource.")
    if (form.data.grant_type === "authorization_code") return this.exchange(form.data)
    if (form.data.grant_type === "refresh_token") return this.refresh(form.data)
    throw new McpOAuthError("unsupported_grant_type", "Use an authorization code or a refresh token.")
  }

  /** The current account behind an access token, or null. */
  async authenticate(token: string): Promise<AuthUser | null> {
    const ref = this.open("access", token)
    if (!ref || ref.expiresAt <= this.now()) return null
    const grant = await this.load(ref)
    if (!grant || grant.code || grant.expiresAt <= this.now()) return null
    const user = await this.currentUser(grant, this.store, await this.signInState(grant))
    if (user === UNAVAILABLE) return null
    // The account changed under the approval. End it, so undoing the change later cannot bring it back.
    if (!user) await this.update(ref, () => null)
    return user
  }

  /** Names the approval behind a token Moyai sealed, without a lookup. Not proof that it still works. */
  approval(token?: string): string | null {
    const ref = token ? this.open("access", token) : null
    return ref && `${ref.owner}:${ref.id}`
  }

  async revoke(token: string): Promise<void> {
    const ref = this.open("refresh", token) ?? this.open("access", token)
    if (ref) await this.update(ref, () => null)
  }

  async connections(user: AuthUser): Promise<McpConnection[]> {
    const live = []
    for (const found of await this.grants(await this.owner(user))) {
      if (found.grant.code || found.grant.expiresAt <= this.now()) continue
      // A refused one stays listed: it can work again, so the person must be able to remove it.
      const current = await this.currentUser(found.grant, this.store, await this.signInState(found.grant))
      if (current) live.push({ ...found, paused: current === UNAVAILABLE })
      else await this.update({ owner: await this.owner(user), id: found.id }, () => null)
    }
    return live.sort((a, b) => b.grant.createdAt - a.grant.createdAt)
      .map(({ id, grant, paused }) => ({
        id, clientName: grant.clientName, createdAt: new Date(grant.createdAt).toISOString(),
        lastRefreshedAt: new Date(grant.rotatedAt).toISOString(), paused,
      }))
  }

  async disconnect(user: AuthUser, id: string): Promise<boolean> {
    let found = false
    await this.update({ owner: await this.owner(user), id }, grant => {
      found = Boolean(grant)
      return null
    })
    return found
  }

  private async exchange(body: unknown) {
    const parsed = Exchange.safeParse(body)
    if (!parsed.success) throw new McpOAuthError("invalid_request", "Expected a code, client, callback and PKCE verifier.")
    const input = parsed.data
    const ref = this.open("code", input.code)
    const client = this.box.open<Client>("client", input.client_id)
    if (!client) throw invalidClient()
    if (!ref) throw invalidGrant()
    const now = this.now()
    let issued = false
    const loaded = await this.load(ref)
    // Checked before the transaction starts, so its lookups never wait on a connection the transaction holds.
    const sso = loaded ? await this.signInState(loaded) : "ok"
    await this.update(ref, async (grant, store) => {
      if (!grant) return null
      // A second exchange while the code is still fresh means it leaked, so the tokens from the first one stop
      // working too. An old code found later in a log or a browser history must not end a working approval.
      if (!grant.code) return ref.expiresAt > now ? null : grant
      if (ref.expiresAt <= now) return null
      if (grant.clientId !== client.id || grant.code.redirectUri !== input.redirect_uri
        || grant.code.challenge !== sha256(input.code_verifier)) return grant
      const current = await this.currentUser(grant, store, sso)
      if (!current || current === UNAVAILABLE) return grant
      issued = true
      const { code: _code, ...rest } = grant
      return { ...rest, generation: 1, rotatedAt: now, expiresAt: Math.min(now + IDLE_MS, rest.createdAt + LIFETIME_MS) }
    })
    if (!issued) throw invalidGrant()
    const until = (await this.load(ref))?.expiresAt ?? 0
    // Connecting again replaces the client's earlier approvals. Replacements for one person and client take turns,
    // so the latest exchange wins whatever the clocks say, and one that was itself replaced meanwhile is refused.
    const turn = `mcp-oauth-replace:${ref.owner}:${client.id}`
    let replaced = false
    // Everything inside uses the turn's own connection, so waiting sign-ins cannot starve it of one.
    await this.store.updateGatewayGrant(turn, async (held, store) => {
      const live = (await this.grants(ref.owner, store)).filter(other => other.grant.clientId === client.id && !other.grant.code)
      replaced = !live.some(other => other.id === ref.id)
      if (replaced) return held
      for (const other of live) {
        if (other.id !== ref.id) await this.update({ owner: ref.owner, id: other.id }, () => null, store)
      }
      return held
    })
    if (replaced) throw invalidGrant()
    return this.issue(ref, 1, until)
  }

  private async refresh(body: unknown) {
    const parsed = Refresh.safeParse(body)
    if (!parsed.success) throw new McpOAuthError("invalid_request", "Expected a refresh token and client.")
    const ref = this.open("refresh", parsed.data.refresh_token)
    const client = this.box.open<Client>("client", parsed.data.client_id)
    if (!client) throw invalidClient()
    if (!ref) throw invalidGrant()
    const now = this.now()
    let generation = 0
    let until = 0
    const loaded = await this.load(ref)
    const sso = loaded ? await this.signInState(loaded) : "ok"
    await this.update(ref, async (grant, store) => {
      if (!grant || grant.expiresAt <= now) return null
      if (grant.clientId !== client.id) return grant
      const current = await this.currentUser(grant, store, sso)
      const retried = ref.generation === grant.generation - 1 && (grant.held || now - grant.rotatedAt < ROTATION_GRACE_MS)
      if (current === UNAVAILABLE) return retried && !grant.held ? { ...grant, held: true } : grant
      if (!current) return null
      if (ref.generation === grant.generation) {
        generation = grant.generation + 1
        until = Math.min(now + IDLE_MS, grant.createdAt + LIFETIME_MS)
        return { ...grant, generation, rotatedAt: now, expiresAt: until, held: undefined }
      }
      if (retried) {
        generation = grant.generation
        until = grant.expiresAt
        return grant.held ? { ...grant, rotatedAt: now, held: undefined } : grant
      }
      // An old refresh token came back: someone else may hold it.
      return null
    })
    if (!generation) throw invalidGrant()
    return this.issue(ref, generation, until)
  }

  /** Neither token claims more life than the approval has left, so a client sees its real deadline. */
  private issue({ owner, id }: Pick<Reference, "owner" | "id">, generation: number, until: number) {
    const now = this.now()
    const access = Math.max(0, Math.min(now + ACCESS_SECONDS * 1000, until))
    return {
      access_token: this.seal("access", { owner, id, generation, expiresAt: access }),
      refresh_token: this.seal("refresh", { owner, id, generation, expiresAt: Math.min(now + IDLE_MS, until) }),
      token_type: "Bearer", expires_in: Math.floor((access - now) / 1000),
    }
  }

  private async client(request: McpAuthorizationRequest): Promise<Client> {
    const client = this.box.open<Client>("client", request.client_id)
    if (!client || !client.redirectUris.some(uri => sameRedirect(uri, request.redirect_uri))) {
      throw new McpOAuthError("invalid_request", "This app isn’t registered with Moyai. Connect again from the app.")
    }
    // An admin may have changed the gateway since the client registered.
    await this.assertCallback(request.redirect_uri)
    if (request.resource && request.resource !== this.resource) throw new McpOAuthError("invalid_target", "This request is for another server.")
    return client
  }

  private async assertCallback(uri: string) {
    if (loopback(uri) || (await this.callbacks()).includes(uri)) return
    throw new McpOAuthError("invalid_redirect_uri",
      "Moyai only accepts callbacks on this computer or on its AI gateway. An admin can allow others with MOYAI_MCP_REDIRECT_URIS.")
  }

  /** One person's approvals live together, whichever of their sign-in methods approved them. */
  private async owner(user: AuthUser) { return sha256((await this.account(user))?.id ?? directoryId(user)) }

  /** The person's directory row, undefined when this deployment has no directory, or null when it is gone or disabled. */
  private async account(user: Identity, store = this.store): Promise<Account | null | undefined> {
    if (!usesDirectory(this.config)) return undefined
    const row = await findDirectoryUser(store, user.subject ?? user.id)
    if (!row || row.disabled) return null
    const { id, createdAt, sessionEpoch, teamId, role } = row
    return { id, createdAt, sessionEpoch, teamId, role }
  }

  /** The browser sign-in behind an approval, renewed first when it is due. Runs outside any transaction. */
  private async signInState(grant: Grant): Promise<SignInState> {
    if (grant.signIn === undefined) return "ok"
    await this.renew?.(grant.user).catch(() => undefined)
    const status = await this.signIn?.(grant.user.id).catch(() => undefined)
    // A different browser sign-in since approval, rejected or not, may be a sign-in that was rejected and
    // renewed. The client asks for approval again.
    if (status?.signedInAt !== undefined && status.signedInAt !== grant.signIn) return "ended"
    // Rejected by the identity provider: the browser stopped working too, so the approval ends.
    if (status && !status.active && status.reason === "rejected") return "ended"
    // A sign-in that is gone, or that cannot be read, refuses the approval for now. That can be a settings change in
    // progress, so it is not ended. One that only lapsed or was interrupted renews itself.
    if (!status || !status.active && status.reason !== "expired" && status.reason !== "interrupted") return "unavailable"
    return "ok"
  }

  /** The browser sign-in an approval is bound to, or none when the account has no single sign-on session. */
  private async signedInAt(userId: string): Promise<{ signIn: number } | undefined> {
    // A failed lookup refuses the approval: saving it unbound would skip the sign-in checks for good.
    const status = await this.signIn?.(userId).catch(() => {
      throw new McpOAuthError("temporarily_unavailable", "Your sign-in could not be checked. Try again.")
    })
    if (!status) return undefined
    return { signIn: status.signedInAt ?? 0 }
  }

  private async currentUser(grant: Grant, store = this.store, sso: SignInState = "ok"): Promise<AuthUser | null | typeof UNAVAILABLE> {
    if (sso === "ended") return null
    if (sso === "unavailable") return UNAVAILABLE
    const row = await this.account(grant.user, store)
    if (row === undefined) return grant.user
    if (!row || accountKey(row) !== grant.account) return null
    if (row.teamId !== grant.team) return UNAVAILABLE
    return { ...grant.user, role: row.role, permissions: await resolveRolePermissions(store, row.role) }
  }

  private seal(kind: TokenKind, ref: Reference) { return `moyai_mcp_${kind}_${this.box.seal(kind, ref)}` }

  private open(kind: TokenKind, token: string): Reference | null {
    const prefix = `moyai_mcp_${kind}_`
    return token.startsWith(prefix) ? this.box.open<Reference>(kind, token.slice(prefix.length)) : null
  }

  private key({ owner, id }: Pick<Reference, "owner" | "id">) { return `${APPROVALS}${owner}:${id}` }

  private async load(ref: Pick<Reference, "owner" | "id">) {
    const key = this.key(ref)
    return this.box.open<Grant>(key, await this.store.getGatewayGrant(key))
  }

  private async save(ref: Pick<Reference, "owner" | "id">, grant: Grant) { await this.update(ref, () => grant) }

  private async update(
    ref: Pick<Reference, "owner" | "id">,
    change: (grant: Grant | null, store: Store) => Grant | null | Promise<Grant | null>,
    within = this.store,
  ) {
    const key = this.key(ref)
    await within.updateGatewayGrant(key, async (raw, store) => {
      const current = this.box.open<Grant>(key, raw)
      const next = await change(current, store)
      return next === current ? raw : next && this.box.seal(key, next)
    })
  }

  private async grants(owner: string, within = this.store) {
    const prefix = `${APPROVALS}${owner}:`
    return (await within.listGatewayGrants(prefix)).flatMap(({ key, encrypted }) => {
      const grant = this.box.open<Grant>(key, encrypted)
      return grant ? [{ id: key.slice(prefix.length), grant }] : []
    })
  }

  /** Clears everyone's lapsed approvals and unused codes, so those of people who never return do not pile up. */
  private async removeExpired() {
    for (const { key, encrypted } of await this.store.listGatewayGrants(APPROVALS)) {
      const grant = this.box.open<Grant>(key, encrypted)
      if (!grant || grant.expiresAt > this.now()) continue
      const [owner, id] = key.slice(APPROVALS.length).split(":")
      // Decide on the approval as it is now: a code exchanged since the listing made it live.
      await this.update({ owner, id }, current => current && current.expiresAt > this.now() ? current : null)
    }
  }
}
