import type { AgentChatConfig, ModelCatalog } from "../agentchat/host.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { SecretBox, type SenderLogin, type WorkspaceSessions } from "../workspace/messages.js"
import { TeamsAdapter } from "./adapter.js"
import { TeamsTokenClient, TeamsTokenVerifier } from "./auth.js"
import { TeamsChat } from "./chat.js"
import { TeamsConnector } from "./connector.js"
import { TeamsReferences } from "./references.js"

/** Wires a Teams bot registration into an AgentChat host. */
export function createTeamsChat(
  teams: NonNullable<AppConfig["teams"]>, store: Store, config: AgentChatConfig, sessions: WorkspaceSessions,
  login?: SenderLogin, isActive?: (directoryId: string) => Promise<boolean>, listModels?: ModelCatalog,
  fetcher: typeof fetch = fetch,
) {
  const references = new TeamsReferences(store, new SecretBox(config.sessionSecret))
  const connector = new TeamsConnector(new TeamsTokenClient(teams, { fetch: fetcher }), fetcher)
  const adapter = new TeamsAdapter(teams.appId, new TeamsTokenVerifier(teams.appId, { fetch: fetcher }), connector, references, teams.allowedTenants)
  return new TeamsChat(adapter, references, store, config, sessions, login, isActive, listModels)
}
