import { createHmac, randomBytes } from "node:crypto"
import type { Run, Session } from "@moyai/shared"
import { DEFAULT_SESSION_SECRET, type AppConfig } from "../config.js"
import { usesDirectory } from "../auth/auth.js"
import type { Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import type { GitHubAccess, RepositoryWorkspaceContext } from "../github.js"
import { SecretBox } from "../workspace/messages.js"
import { GatewayCredentials } from "./gateway.js"
import type { GitProviderRegistry } from "../git-providers/registry.js"
import { GitHubCredentials } from "./github.js"
import { humanRunPrincipal, inheritedTaskScope, runPrincipal, secretsBot } from "./grants.js"
import { OnePasswordSecrets } from "./onepassword.js"
import { botSecretsKey, SecretLists } from "./personal-secrets.js"
import { SlackCredentials, type WorkspaceTools } from "./slack.js"
import type { TurnHooks } from "../runtime/turn-hooks.js"

const fallbackRelaySecret = randomBytes(32).toString("base64url")

export class CredentialBroker {
  readonly github: GitHubCredentials
  readonly gateway: GatewayCredentials
  readonly slack: SlackCredentials
  readonly personalSecrets: SecretLists
  readonly botSecrets: SecretLists
  readonly onePassword: OnePasswordSecrets

  constructor(private readonly config: AppConfig, private readonly store: Store, github: GitHubAccess, gateway: LiteLLMGateway,
    workspaceTools?: WorkspaceTools, providers?: GitProviderRegistry, hooks?: TurnHooks) {
    const box = new SecretBox(config.sessionSecret)
    const gitBox = new SecretBox(config.sessionSecret.length >= 32 ? config.sessionSecret : fallbackRelaySecret, "moyai-git-relay-v1")
    this.github = new GitHubCredentials(config, store, github, box, gitBox, providers)
    this.gateway = new GatewayCredentials(store, gateway)
    this.slack = new SlackCredentials(workspaceTools)
    // The chat workspace joins a turn as a before("turn") hook. Its lookup had no deadline
    // before it was a hook, so it keeps the longest one the runner allows.
    hooks?.before("turn", async turn => ({ ...turn, workspace: await this.slack.forTurn(turn.session, turn.run, turn.actor, turn.source) }),
      { name: "workspace", timeoutMs: 2_147_483_647 })
    this.personalSecrets = new SecretLists(config, store, box, userId => `user-secrets:${userId}`)
    this.botSecrets = new SecretLists(config, store, box, botSecretsKey)
    this.onePassword = new OnePasswordSecrets(config, store, box)
  }

  /**
   * Values to redact from a turn picked up after a restart. The turn may have
   * started before the bot, automation or account stopped qualifying, so a
   * bot's secrets are covered for every turn its owner is behind, and a
   * person's for every turn they wrote or an automation started as them.
   */
  async submittedSecrets(run: Run) {
    const userId = humanRunPrincipal(run) ?? (run.initiatorSource === "automation" ? run.initiatorUserId : null)
    const session = await this.store.getSession(run.sessionId)
    const bot = session?.botId ? await this.store.getBot(session.botId) : null
    return [
      ...(userId ? Object.values(await this.personalSecrets.read(userId)) : []),
      ...(bot && bot.ownerId === run.initiatorUserId ? Object.values(await this.botSecrets.read(bot.id)) : []),
    ]
  }

  async turnBundle(session: Session, run: Run, harnessId: string, repositories: RepositoryWorkspaceContext,
    gateway: Awaited<ReturnType<GatewayCredentials["forTurn"]>>, slack: Awaited<ReturnType<SlackCredentials["forTurn"]>>,
    gatewayMcpToken: typeof gateway.gatewayMcpToken) {
    const userId = await runPrincipal(this.store, run)
    const { env, redactions } = await this.github.workspaceEnv(session, run, repositories)
    const botId = await secretsBot(this.store, run, usesDirectory(this.config))
    const own = userId && !await inheritedTaskScope(this.store, run) ? await this.personalSecrets.read(userId) : {}
    const bots = botId ? await this.botSecrets.read(botId) : {}
    // The runner takes one list. A bot's own secret wins over its owner's of the same name.
    const personalSecrets = { ...own, ...bots }
    const { sessionSecret } = this.config
    const nativeStateKey = userId && sessionSecret !== DEFAULT_SESSION_SECRET && sessionSecret.length >= 32
      ? createHmac("sha256", sessionSecret)
        .update(JSON.stringify(["native-checkpoint-v1", session.id, userId, harnessId])).digest("base64url")
      : undefined
    return {
      credentials: {
        initiatorUserId: run.initiatorSource === "automation" ? `automation:${run.id}` : userId,
        nativeStateKey, personalSecrets,
        slackToken: slack?.slackToken, slackScope: slack?.slackScope, slackOrigin: slack?.slackOrigin,
        gatewayBaseUrl: gateway.gatewayBaseUrl, gatewayApiKey: gateway.gatewayApiKey,
        gatewayImageToken: gateway.gatewayImageToken, gatewayScriptToken: gateway.gatewayScriptToken,
        gatewayMcpToken, skills: gateway.skills,
      },
      workspaceFiles: repositories.workspaceFiles,
      env,
      // Both values of a shared name: the workspace may still hold the other from an earlier turn.
      redactions: [...Object.values(own), ...Object.values(bots), ...redactions, ...(nativeStateKey ? [nativeStateKey] : [])],
    }
  }
}
