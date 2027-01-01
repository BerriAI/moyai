import { createHash, randomBytes, randomUUID } from "node:crypto"
import { isMcpHeaderId, mcpAuthTypeNeedsUserOAuth, type GatewayMcpServer } from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { LiteLLMGateway, McpAuthStatus } from "./litellm.js"
import type { DelegatedGatewayLogin } from "./login.js"

const statePurpose = "mcp-oauth"
const stateTtlMs = 10 * 60_000
const statusConcurrency = 4

/** RFC 7636 section 4.2 requires an S256 challenge over the ASCII verifier. */
export const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier, "ascii").digest("base64url")
export const connectorStartPath = (id: string) => `/api/integrations/connectors/${encodeURIComponent(id)}/oauth/start`

const pendingKey = (userId: string, serverId: string) => `connector-oauth:pending:${userId}:${serverId}`

export class ConnectorOAuthError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message) }
}

/** A posted Slack card to flip, and the session to wake, once this person's OAuth completes. */
export interface PendingConnectorCard {
  installation: string
  channel: string
  ts: string
  threadTs?: string
  sessionId: string
  originRunId: string
  teamId: string | null
  linkId: string
  senderId: string
  expiresAt: number
}

export interface ConnectorConnected {
  userId: string
  server: Pick<GatewayMcpServer, "id" | "name">
  pending: PendingConnectorCard[]
}

interface OAuthState {
  userId: string
  serverId: string
  verifier: string
  nonce: string
  expires: number
  /** Started from the web app's sign-in window, which the result page may close. */
  popup?: boolean
}

/**
 * Per-user OAuth for gateway MCP connectors. Moyai only brokers the browser
 * hand-off and reads boolean status: tokens live on the LiteLLM gateway,
 * stored there via its own credential endpoints, never in Moyai's database.
 */
export class ConnectorOAuth {
  readonly callbackPath = "/api/integrations/connectors/oauth/callback"
  private readonly handlers: Array<(event: ConnectorConnected) => Promise<void>> = []

  constructor(
    private readonly store: Store,
    private readonly gateway: LiteLLMGateway,
    private readonly login: DelegatedGatewayLogin,
    private readonly publicUrl: string,
  ) {}

  /** Runs after a person completes a connector's OAuth, e.g. to flip Slack cards and wake sessions. */
  onConnected(handler: (event: ConnectorConnected) => Promise<void>) {
    this.handlers.push(handler)
  }

  startPath(serverId: string): string {
    return connectorStartPath(serverId)
  }

  connectUrl(serverId: string): string {
    return this.publicUrl + this.startPath(serverId)
  }

  /** The servers this account can see, so a connect request can never probe foreign server IDs. */
  async visibleServer(userId: string, serverId: string): Promise<GatewayMcpServer | undefined> {
    const servers = await this.gateway.listMcpServers(userId)
    return servers.find(server => server.id === serverId)
  }

  /** This account's connectors with per-user auth state filled in. */
  async serversFor(userId: string): Promise<GatewayMcpServer[]> {
    return this.decorateAuthStatus(userId, await this.gateway.listMcpServers(userId))
  }

  /** Snapshot completion before checking status, then carry it across the Slack post. */
  async prepareCard(userId: string, connector: string) {
    const servers = await this.gateway.listMcpServers(userId)
    const server = servers.find(item => item.id === connector)
      ?? servers.find(item => item.name.toLowerCase() === connector.toLowerCase())
    if (!server) return
    // The continuation sends exactly one server in the comma-delimited MCP header.
    if (!isMcpHeaderId(server.id)) {
      throw new ConnectorOAuthError("This connector cannot resume from Slack. Connect it from Connectors instead.")
    }
    const { completion } = await this.pending(this.store, pendingKey(userId, server.id))
    await this.decorateAuthStatus(userId, [server])
    return { server, completion }
  }

  authStatusOf(status: McpAuthStatus | null): GatewayMcpServer["authStatus"] {
    if (!status) return undefined
    if (!status.has_credential) return "needs_auth"
    return status.is_expired ? "expired" : "connected"
  }

  /** Adds this account's per-user auth state to every OAuth-style server, best effort. */
  async decorateAuthStatus(userId: string, servers: GatewayMcpServer[]): Promise<GatewayMcpServer[]> {
    const queue = servers.filter(server => mcpAuthTypeNeedsUserOAuth(server.authType)).values()
    const worker = async () => {
      for (const server of queue) {
        const status = await this.gateway.mcpAuthStatus(userId, server.id).catch(() => null)
        server.authStatus = this.authStatusOf(status)
        if (server.authStatus) server.userConnection = server.authStatus === "connected" ? "connected" : "needed"
      }
    }
    await Promise.all(Array.from({ length: statusConcurrency }, worker))
    return servers
  }

  /**
   * Starts the OAuth hand-off and returns the upstream authorization URL for
   * the person's browser. The state is sealed server-side and single-use.
   */
  async begin(userId: string, serverId: string, popup = false): Promise<string> {
    const server = await this.visibleServer(userId, serverId)
    if (!server) throw new ConnectorOAuthError("No such connector is available to this account.", 404)
    if (!mcpAuthTypeNeedsUserOAuth(server.authType)) {
      throw new ConnectorOAuthError("This connector does not use a per-user OAuth sign-in.")
    }
    if (server.needsOAuthClient) {
      throw new ConnectorOAuthError("An admin needs to finish setting up this connector first. Open it in Connectors and choose Set up.", 409)
    }
    if (serverId === "." || serverId === "..") throw new ConnectorOAuthError("Invalid connector ID.")
    const verifier = randomBytes(32).toString("base64url")
    const state: OAuthState = {
      userId, serverId, verifier, nonce: randomUUID(), expires: Date.now() + stateTtlMs, ...(popup && { popup }),
    }
    return this.gateway.mcpAuthorizeLocation(userId, serverId, {
      redirectUri: this.publicUrl + this.callbackPath,
      state: this.login.seal(statePurpose, state),
      codeChallenge: pkceChallenge(verifier),
    })
  }

  /**
   * Which sign-in a callback belongs to, without using the state up. Null when it cannot be read or was
   * started by another account. A signed-out browser may ask: the state only ever travels in the browser
   * that started the sign-in, and the answer leads to a start that asks for a sign-in first.
   */
  describe(userId: string | undefined, sealedState: string): { serverId: string; popup: boolean } | null {
    const state = this.login.open<OAuthState>(statePurpose, sealedState)
    if (!state || (userId !== undefined && state.userId !== userId) || typeof state.serverId !== "string") return null
    return { serverId: state.serverId, popup: state.popup === true }
  }

  /**
   * Finishes the hand-off for the signed-in person: exchanges the code,
   * stores the credential on the gateway, then notifies completion handlers.
   */
  async complete(userId: string, code: string, sealedState: string): Promise<{ server: Pick<GatewayMcpServer, "id" | "name">; popup: boolean }> {
    const state = this.login.open<OAuthState>(statePurpose, sealedState)
    if (!state || typeof state.expires !== "number" || state.expires <= Date.now()) {
      throw new ConnectorOAuthError("This connector sign-in link expired. Start again from the Connect button.")
    }
    if (state.userId !== userId) {
      throw new ConnectorOAuthError("This connector sign-in belongs to a different Moyai account.", 403)
    }
    if (!await this.store.recordWebhookDelivery(`connector-oauth:${state.nonce}`, "connector-oauth")) {
      throw new ConnectorOAuthError("This connector sign-in link was already used. Start again from the Connect button.")
    }
    const token = await this.gateway.mcpExchangeCode(userId, state.serverId, {
      code, redirectUri: this.publicUrl + this.callbackPath, codeVerifier: state.verifier,
    })
    if (token.litellm_credential_stored !== true) {
      await this.gateway.mcpStoreCredential(userId, state.serverId, token)
    }
    const server = await this.visibleServer(userId, state.serverId).catch(() => undefined)
      ?? { id: state.serverId, name: state.serverId }
    // Honor cards that were still live when the user started this sign-in.
    const pending = await this.finishCards(userId, server.id, state.expires - stateTtlMs)
    await this.notify({ userId, server: { id: server.id, name: server.name }, pending })
    return { server: { id: server.id, name: server.name }, popup: state.popup === true }
  }

  private async notify(event: ConnectorConnected) {
    for (const handler of this.handlers) {
      await handler(event).catch(() => console.warn("A connector-connected handler failed."))
    }
  }

  private async pending(tx: Store, key: string) {
    const value = (await tx.getSetting(key))?.value
    const cards: PendingConnectorCard[] = Array.isArray(value?.cards) ? value.cards : []
    const completion = typeof value?.completion === "string" ? value.completion : null
    return { cards, completion }
  }

  /** Commit the Slack receipt together with either a pending card or its wake. */
  async notePending(userId: string, serverId: string, card: PendingConnectorCard,
    observed: string | null = null, name = serverId): Promise<void> {
    const key = pendingKey(userId, serverId)
    const resumed = await this.store.withDirectoryLock(async tx => {
      const receipt = "connector-card:" + JSON.stringify([card.installation, card.channel, card.ts])
      if (await tx.hasWebhookDelivery(receipt)) return false
      const { cards, completion } = await this.pending(tx, key)
      const completedDuringPost = completion !== null && completion !== observed
      // A concurrent callback handles all earlier cards. This post can only claim its own.
      const queued = completedDuringPost && await this.queueWake(tx, userId, serverId, card, observed)
      if (!completedDuringPost) {
        const since = Date.now() - stateTtlMs
        await tx.putSetting(key, { completion, cards: [...cards.filter(c => c.expiresAt > since), card] })
      }
      await tx.recordWebhookDelivery(receipt, "connector-card")
      return queued
    })
    if (resumed) await this.notify({ userId, server: { id: serverId, name }, pending: [card] })
  }

  private async queueWake(tx: Store, userId: string, serverId: string, card: PendingConnectorCard, observed: string | null) {
    // Hold the row until the wake is committed. A deleted session cannot satisfy the foreign key.
    const session = await tx.getSession(card.sessionId, "update")
    if (!session || session.status === "archived" || session.userId !== userId || session.teamId !== card.teamId) return false
    // Posts started before the same consent share a receipt, even if a second callback finishes first.
    const receipt = "connector-wake:" + JSON.stringify([userId, serverId, observed, card.sessionId])
    if (await tx.hasWebhookDelivery(receipt)) return true
    await tx.saveWake({
      id: randomUUID(), sessionId: card.sessionId, userId, teamId: card.teamId, connectorId: serverId,
      originRunId: card.originRunId, slack: { linkId: card.linkId, senderId: card.senderId },
      prompt: "The requested connector is now authorized. Discover its tools with ToolSearch if available and continue the waiting task now. Report the result or blocker in the original conversation.",
      dueAt: new Date().toISOString(),
    })
    await tx.recordWebhookDelivery(receipt, "connector-wake")
    return true
  }

  // Publish a new completion marker even when Slack has yet to return the first card receipt.
  private async finishCards(userId: string, serverId: string, startedAt: number): Promise<PendingConnectorCard[]> {
    const key = pendingKey(userId, serverId)
    return this.store.withDirectoryLock(async tx => {
      const { cards, completion: observed } = await this.pending(tx, key)
      const eligible = cards.filter(card => card.expiresAt > startedAt)
      const sessions = new Map<string, boolean>()
      for (const card of eligible.toReversed()) {
        if (sessions.has(card.sessionId)) continue
        sessions.set(card.sessionId, await this.queueWake(tx, userId, serverId, card, observed))
      }
      await tx.putSetting(key, { completion: randomUUID(), cards: [] })
      return eligible.filter(card => sessions.get(card.sessionId))
    })
  }
}
