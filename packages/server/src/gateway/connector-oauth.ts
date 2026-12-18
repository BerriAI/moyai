import { createHash, randomBytes, randomUUID } from "node:crypto"
import { mcpAuthTypeNeedsUserOAuth, type GatewayMcpServer } from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { LiteLLMGateway, McpAuthStatus } from "./litellm.js"
import type { DelegatedGatewayLogin } from "./login.js"

const statePurpose = "mcp-oauth"
const stateTtlMs = 10 * 60_000
const statusConcurrency = 4

/** RFC 7636 section 4.2 requires an S256 challenge over the ASCII verifier. */
export const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier, "ascii").digest("base64url")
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
    return `/api/integrations/connectors/${encodeURIComponent(serverId)}/oauth/start`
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
  async begin(userId: string, serverId: string): Promise<string> {
    const server = await this.visibleServer(userId, serverId)
    if (!server) throw new ConnectorOAuthError("No such connector is available to this account.", 404)
    if (!mcpAuthTypeNeedsUserOAuth(server.authType) || !/^[a-zA-Z0-9_-]+$/.test(serverId)) {
      throw new ConnectorOAuthError("This connector does not use a per-user OAuth sign-in.")
    }
    const verifier = randomBytes(32).toString("base64url")
    const state: OAuthState = {
      userId, serverId, verifier, nonce: randomUUID(), expires: Date.now() + stateTtlMs,
    }
    return this.gateway.mcpAuthorizeLocation(userId, serverId, {
      redirectUri: this.publicUrl + this.callbackPath,
      state: this.login.seal(statePurpose, state),
      codeChallenge: pkceChallenge(verifier),
    })
  }

  /**
   * Finishes the hand-off for the signed-in person: exchanges the code,
   * stores the credential on the gateway, then notifies completion handlers.
   */
  async complete(userId: string, code: string, sealedState: string): Promise<{ server: Pick<GatewayMcpServer, "id" | "name"> }> {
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
    await this.resume(userId, server, state.expires - stateTtlMs)
    return { server: { id: server.id, name: server.name } }
  }

  private async resume(userId: string, server: Pick<GatewayMcpServer, "id" | "name">, startedAt: number) {
    const pending = await this.queuePending(userId, server.id, startedAt)
    const event: ConnectorConnected = { userId, server: { id: server.id, name: server.name }, pending }
    for (const handler of this.handlers) {
      await handler(event).catch(() => console.warn("A connector-connected handler failed."))
    }
  }

  /** Remembers a posted Connect card so completion can flip it and wake its session. */
  async notePending(userId: string, serverId: string, card: PendingConnectorCard): Promise<void> {
    const key = pendingKey(userId, serverId)
    const recorded = await this.store.withDirectoryLock(async tx => {
      const receipt = JSON.stringify([card.installation, card.channel, card.ts])
      if (!await tx.recordWebhookDelivery("connector-card:" + receipt, "connector-card")) return false
      // An in-flight OAuth callback can still claim a card for one state lifetime.
      const current = await this.readPending(tx, key, Date.now() - stateTtlMs)
      const kept = current.filter(entry => entry.ts !== card.ts || entry.channel !== card.channel)
      await tx.putSetting(key, { cards: [...kept, card] })
      return true
    })
    if (!recorded) return
    // Consent may finish between the initial status check and Slack confirming the post.
    // Check after committing the card so either this path or the callback will consume it.
    const status = await this.gateway.mcpAuthStatus(userId, serverId).catch(() => null)
    if (this.authStatusOf(status) === "connected") {
      const server = await this.visibleServer(userId, serverId).catch(() => undefined)
      await this.resume(userId, server ?? { id: serverId, name: serverId }, Date.now())
    }
  }

  private async readPending(tx: Store, key: string, since: number): Promise<PendingConnectorCard[]> {
    const stored = await tx.getSetting(key)
    const cards = (stored?.value as { cards?: PendingConnectorCard[] } | null)?.cards
    return Array.isArray(cards) ? cards.filter(card => card && card.expiresAt > since) : []
  }

  // Enqueue and consume in one transaction. Never hold a database lock during a Slack request.
  private async queuePending(userId: string, serverId: string, startedAt: number): Promise<PendingConnectorCard[]> {
    const key = pendingKey(userId, serverId)
    return this.store.withDirectoryLock(async tx => {
      const cards = await this.readPending(tx, key, startedAt)
      const sessions = new Set<string>()
      for (const card of cards.toReversed()) {
        if (sessions.has(card.sessionId)) continue
        // Hold the row until the wake is committed. A missing session cannot satisfy the foreign key.
        const session = await tx.getSession(card.sessionId, "update")
        if (!session || session.status === "archived" || session.userId !== userId || session.teamId !== card.teamId) continue
        sessions.add(card.sessionId)
        await tx.saveWake({
          id: randomUUID(), sessionId: card.sessionId, userId, teamId: card.teamId, connectorId: serverId,
          originRunId: card.originRunId, slack: { linkId: card.linkId, senderId: card.senderId },
          prompt: "The requested connector is now authorized. Continue the task that was waiting for it.",
          dueAt: new Date().toISOString(),
        })
      }
      await tx.putSetting(key, null)
      return cards.filter(card => sessions.has(card.sessionId))
    })
  }
}
