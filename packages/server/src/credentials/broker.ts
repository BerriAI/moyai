import { createHmac, randomBytes } from "node:crypto"
import type { Run, Session } from "@moyai/shared"
import { DEFAULT_SESSION_SECRET, type AppConfig } from "../config.js"
import { usesDirectory } from "../auth/auth.js"
import { turnSecretsKey, type Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import type { GitHubAccess, RepositoryWorkspaceContext } from "../github.js"
import { assertWorkspaceEncryptionSecret, SecretBox } from "../workspace/messages.js"
import { GatewayCredentials } from "./gateway.js"
import type { GitProviderRegistry } from "../git-providers/registry.js"
import { GitHubCredentials } from "./github.js"
import { CredentialHooks, type WorkspaceGrant } from "./hooks.js"
import { humanRunPrincipal, inheritedTaskScope, runPrincipal, secretsBot } from "./grants.js"
import { OnePasswordSecrets } from "./onepassword.js"
import { botSecretsKey, SecretLists } from "./personal-secrets.js"
import { SlackCredentials, type TurnActor, type WorkspaceTools } from "./slack.js"

const fallbackRelaySecret = randomBytes(32).toString("base64url")

/** What the credential hooks grant one turn: the workspace grant, plus the secrets the other hooks named. */
export type TurnGrant = WorkspaceGrant & { secrets?: Record<string, string> }

export class CredentialBroker {
  readonly github: GitHubCredentials
  readonly gateway: GatewayCredentials
  readonly slack: SlackCredentials
  readonly personalSecrets: SecretLists
  readonly botSecrets: SecretLists
  readonly onePassword: OnePasswordSecrets
  /** Where a credential is attached to a turn. Slack's workspace grant is the built-in one. */
  readonly hooks = new CredentialHooks()
  private readonly box: SecretBox
  /** Runs this process knows to hold sealed hook secrets, from sealing them or from reading them back on a resume. */
  private readonly sealed = new Set<string>()

  constructor(private readonly config: AppConfig, private readonly store: Store, github: GitHubAccess, gateway: LiteLLMGateway,
    workspaceTools?: WorkspaceTools, providers?: GitProviderRegistry) {
    const box = this.box = new SecretBox(config.sessionSecret)
    const gitBox = new SecretBox(config.sessionSecret.length >= 32 ? config.sessionSecret : fallbackRelaySecret, "moyai-git-relay-v1")
    this.github = new GitHubCredentials(config, store, github, box, gitBox, providers)
    this.gateway = new GatewayCredentials(store, gateway)
    this.slack = new SlackCredentials(workspaceTools)
    this.personalSecrets = new SecretLists(config, store, box, userId => `user-secrets:${userId}`)
    this.botSecrets = new SecretLists(config, store, box, botSecretsKey)
    this.onePassword = new OnePasswordSecrets(config, store, box)
    this.hooks.register("slack", async ({ session, run, actor, source }) => {
      const workspace = await this.slack.forTurn(session, run, actor, source)
      return workspace && { workspace }
    }, { builtIn: true })
  }

  /**
   * Asks the credential hooks what this turn carries. Every granted value joins `redactions` at once. Secrets
   * from hooks are also saved sealed before the request can be sent, so a turn picked up after a restart still
   * redacts them.
   */
  async forTurn(session: Session, run: Run, actor: TurnActor, source: unknown, redactions: string[]): Promise<TurnGrant | undefined> {
    const { workspace, secrets } = await this.hooks.run({ session, run, actor, source }, redactions)
    const values = Object.values(secrets)
    if (!values.length) return workspace
    assertWorkspaceEncryptionSecret(this.config.sessionSecret)
    const key = turnSecretsKey(run.id)
    // Marked before the write starts, so a turn that ends while this is still saving waits for it under the row's lock.
    this.sealed.add(run.id)
    // A rebuilt request asks the hooks again and may get new values. The earlier ones stay redacted too.
    // Nothing is saved for a turn another part of the request has already failed: turnEnded has run by then.
    await this.store.updateGatewayGrant(key, async (raw, store) => (await store.getRun(run.id))?.finishedAt ? null
      : this.box.seal(key, [...new Set([...this.box.open<string[]>(key, raw) ?? [], ...values])]))
    return { instructions: "", ...workspace, secrets }
  }

  /**
   * Drops the turn's saved hook secrets once its end is committed. A run ended by a restart drops them where it is
   * ended. A run this process sealed for, or read sealed values for, is deleted under the row's lock, which a write
   * still in flight holds. For any other run the row is looked up first: another worker may have sealed it, with no
   * such hook registered here, and only the worker building a request can be writing it.
   */
  turnEnded(store: Store, run: Run) {
    const known = this.sealed.delete(run.id)
    const key = turnSecretsKey(run.id)
    const drop = () => this.store.updateGatewayGrant(key, async () => null)
    store.afterCommit(() => void (known ? drop() : this.store.getGatewayGrant(key).then(raw => raw === null ? undefined : drop())).catch(() => {}))
  }

  /**
   * Whether this run is known to hold sealed hook secrets. A resumed turn starts with its stream chunks held back
   * when it does: the request may have been rebuilt without the secret, and then the runner journals chunks.
   */
  holdsSealed(run: Run) {
    return this.sealed.has(run.id)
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
    const key = turnSecretsKey(run.id)
    const hooked = this.box.open<string[]>(key, await this.store.getGatewayGrant(key)) ?? []
    if (hooked.length) this.sealed.add(run.id)
    return [
      ...hooked,
      ...(userId ? Object.values(await this.personalSecrets.read(userId)) : []),
      ...(bot && bot.ownerId === run.initiatorUserId ? Object.values(await this.botSecrets.read(bot.id)) : []),
    ]
  }

  async turnBundle(session: Session, run: Run, harnessId: string, repositories: RepositoryWorkspaceContext,
    gateway: Awaited<ReturnType<GatewayCredentials["forTurn"]>>, slack: TurnGrant | undefined,
    gatewayMcpToken: typeof gateway.gatewayMcpToken) {
    const userId = await runPrincipal(this.store, run)
    const { env, redactions } = await this.github.workspaceEnv(session, run, repositories)
    const botId = await secretsBot(this.store, run, usesDirectory(this.config))
    const own = userId && !await inheritedTaskScope(this.store, run) ? await this.personalSecrets.read(userId) : {}
    const bots = botId ? await this.botSecrets.read(botId) : {}
    const hooked = slack?.secrets ?? {}
    // The runner takes one list. A bot's own secret wins over its owner's of the same name, and both win over a hook's.
    const personalSecrets = { ...hooked, ...own, ...bots }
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
      // Stream chunks are dropped for a turn that holds any personal secret, and for one that held a hook's secret
      // earlier in the same run: a request rebuilt without it can still meet the earlier value, split across chunks.
      hasPersonalSecrets: Object.keys(personalSecrets).length > 0 || this.holdsSealed(run),
      workspaceFiles: repositories.workspaceFiles,
      env,
      // Both values of a shared name: the workspace may still hold the other from an earlier turn.
      redactions: [...Object.values(hooked), ...Object.values(own), ...Object.values(bots), ...redactions, ...(nativeStateKey ? [nativeStateKey] : [])],
    }
  }
}
