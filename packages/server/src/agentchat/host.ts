import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { HarnessPolicyConfig } from "../harness-policy.js"
import { SecretBox, WorkspaceMessages, type SenderLogin, type WorkspaceSessions } from "../workspace/messages.js"
import type { AgentChatAdapter } from "./adapter.js"
import { deliverOnce } from "./delivery.js"
import type { AgentChatReceipt, AgentChatReply, ChatSurfaceId, ConversationRef } from "./types.js"

export type AgentChatConfig = Pick<AppConfig, "sessionSecret" | "publicUrl" | "defaultModel"> & HarnessPolicyConfig
export type ModelCatalog = (userId: string, revision?: string, options?: { includeAutoRouterLabels?: boolean }) =>
  Promise<readonly { id: string }[]>

/**
 * Base class for a chat surface. It owns what every surface shares: the
 * session engine (account links, conversation to session, turns), the
 * deliver-once ledger, and shutdown. A subclass adds its platform's intake
 * and anything that does not fit the adapter, such as Slack OAuth.
 */
export abstract class AgentChatHost<A extends AgentChatAdapter = AgentChatAdapter> {
  readonly messages: WorkspaceMessages
  protected readonly box: SecretBox
  protected readonly abort = new AbortController()

  constructor(
    readonly adapter: A,
    protected readonly store: Store,
    config: AgentChatConfig,
    sessions: WorkspaceSessions,
    login?: SenderLogin,
    isActive?: (directoryId: string) => Promise<boolean>,
    listModels?: ModelCatalog,
  ) {
    this.box = new SecretBox(config.sessionSecret)
    this.messages = new WorkspaceMessages(
      { id: adapter.id, name: adapter.displayName }, store, config, sessions, login, isActive, listModels)
  }

  get surface(): ChatSurfaceId {
    return this.adapter.id
  }

  /** Posts at most once per key, using this surface's rules for retryable failures. */
  protected deliverOnce<R extends object>(key: string, payload: object, send: () => Promise<R>, beforeSend?: () => Promise<void>) {
    return deliverOnce(this.adapter.delivery, this.store, this.box, key, payload, send, beforeSend)
  }

  /** Sends a reply through the adapter, at most once for this key. */
  protected deliverReply(key: string, ref: ConversationRef, reply: string | AgentChatReply): Promise<AgentChatReceipt> {
    const value = typeof reply === "string" ? { text: reply } : reply
    return this.deliverOnce(key, { ref, value }, () => this.adapter.send(ref, value))
  }

  /** Resumes work a previous process left unfinished. */
  abstract recover(): Promise<void>

  start(): void {}

  async close() {
    this.abort.abort()
  }
}
