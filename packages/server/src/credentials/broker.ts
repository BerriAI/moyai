import { createHmac, randomBytes } from "node:crypto"
import type { Run, Session } from "@moyai/shared"
import { DEFAULT_SESSION_SECRET, type AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import type { GitHubAccess, RepositoryWorkspaceContext } from "../github.js"
import { SecretBox } from "../workspace/messages.js"
import { GatewayCredentials } from "./gateway.js"
import { GitHubCredentials } from "./github.js"
import { humanRunPrincipal, inheritedTaskScope } from "./grants.js"
import { OnePasswordSecrets } from "./onepassword.js"
import { PersonalSecrets } from "./personal-secrets.js"
import { SecretProxy } from "./secret-proxy.js"
import { SlackCredentials, type WorkspaceTools } from "./slack.js"

const fallbackRelaySecret = randomBytes(32).toString("base64url")

export class CredentialBroker {
  readonly github: GitHubCredentials
  readonly gateway: GatewayCredentials
  readonly slack: SlackCredentials
  readonly personalSecrets: PersonalSecrets
  readonly onePassword: OnePasswordSecrets
  readonly secretProxy: SecretProxy

  constructor(private readonly config: AppConfig, private readonly store: Store, github: GitHubAccess, gateway: LiteLLMGateway,
    workspaceTools?: WorkspaceTools) {
    const box = new SecretBox(config.sessionSecret)
    const gitBox = new SecretBox(config.sessionSecret.length >= 32 ? config.sessionSecret : fallbackRelaySecret, "moyai-git-relay-v1")
    this.github = new GitHubCredentials(config, store, github, box, gitBox)
    this.gateway = new GatewayCredentials(store, gateway)
    this.slack = new SlackCredentials(workspaceTools)
    this.personalSecrets = new PersonalSecrets(config, store, box)
    this.onePassword = new OnePasswordSecrets(config, store, box)
    this.secretProxy = new SecretProxy(config, store, box, this.personalSecrets, reference => this.onePassword.readField(reference))
  }

  async turnBundle(session: Session, run: Run, harnessId: string, repositories: RepositoryWorkspaceContext,
    gateway: Awaited<ReturnType<GatewayCredentials["forTurn"]>>, slack: Awaited<ReturnType<SlackCredentials["forTurn"]>>,
    gatewayMcpToken: typeof gateway.gatewayMcpToken, proxy: { trusted: boolean; fields: boolean } = { trusted: false, fields: false }) {
    const userId = humanRunPrincipal(run)
    const { env, redactions } = this.github.workspaceEnv(session, run, repositories)
    const personal = Boolean(userId) && !await inheritedTaskScope(this.store, run)
    const saved = userId && personal ? await this.personalSecrets.read(userId) : {}
    const proxied = this.secretProxy.enabled
      ? await this.secretProxy.forTurn(session, run, { personal, fields: proxy.fields && proxy.trusted }) : undefined
    // A sandbox that cannot use placeholders goes without those secrets. It never gets their real values.
    const placeholders = proxy.trusted ? proxied?.placeholders ?? [] : []
    const personalSecrets = this.secretProxy.enabled
      ? { ...proxied?.values, ...Object.fromEntries(placeholders.map(({ name, value }) => [name, value])) } : saved
    const { sessionSecret } = this.config
    const nativeStateKey = userId && sessionSecret !== DEFAULT_SESSION_SECRET && sessionSecret.length >= 32
      ? createHmac("sha256", sessionSecret)
        .update(JSON.stringify(["native-checkpoint-v1", session.id, userId, harnessId])).digest("base64url")
      : undefined
    return {
      credentials: {
        initiatorUserId: run.initiatorSource === "automation" ? `automation:${run.id}` : userId,
        nativeStateKey, personalSecrets, secretProxy: proxy.trusted ? proxied?.grant : undefined,
        slackToken: slack?.slackToken, slackScope: slack?.slackScope,
        gatewayBaseUrl: gateway.gatewayBaseUrl, gatewayApiKey: gateway.gatewayApiKey,
        gatewayImageToken: gateway.gatewayImageToken, gatewayScriptToken: gateway.gatewayScriptToken,
        gatewayMcpToken, skills: gateway.skills,
      },
      workspaceFiles: repositories.workspaceFiles,
      env,
      placeholders: placeholders.map(({ name, hosts }) => ({ name, hosts })),
      withheldSecrets: proxy.trusted ? [] : proxied?.placeholders.map(({ name }) => name) ?? [],
      // A host can echo a real value back, so those stay redacted alongside their placeholders.
      redactions: [...Object.values(personalSecrets), ...Object.values(saved), ...(proxied?.grant ? [proxied.grant.token] : []), ...redactions, ...(nativeStateKey ? [nativeStateKey] : [])],
    }
  }
}
