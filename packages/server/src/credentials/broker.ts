import { createHmac, randomBytes } from "node:crypto"
import { Secret, seal, type Run, type Session } from "@moyai/shared"
import { DEFAULT_SESSION_SECRET, type AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import type { GitHubAccess, RepositoryWorkspaceContext } from "../github.js"
import { SecretBox } from "../workspace/messages.js"
import { GatewayCredentials } from "./gateway.js"
import type { GitProviderRegistry } from "../git-providers/registry.js"
import { GitHubCredentials } from "./github.js"
import { inheritedTaskScope, runPrincipal } from "./grants.js"
import { onePasswordSource } from "./onepassword.js"
import { PersonalSecrets } from "./personal-secrets.js"
import { SecretSources } from "./secret-sources.js"
import { SlackCredentials, type WorkspaceTools } from "./slack.js"

const fallbackRelaySecret = randomBytes(32).toString("base64url")

export class CredentialBroker {
  readonly github: GitHubCredentials
  readonly gateway: GatewayCredentials
  readonly slack: SlackCredentials
  readonly personalSecrets: PersonalSecrets
  readonly secretSources: SecretSources

  constructor(private readonly config: AppConfig, private readonly store: Store, github: GitHubAccess, gateway: LiteLLMGateway,
    workspaceTools?: WorkspaceTools, providers?: GitProviderRegistry) {
    const box = new SecretBox(config.sessionSecret)
    const gitBox = new SecretBox(config.sessionSecret.length >= 32 ? config.sessionSecret : fallbackRelaySecret, "moyai-git-relay-v1")
    this.github = new GitHubCredentials(config, store, github, box, gitBox, providers)
    this.gateway = new GatewayCredentials(store, gateway)
    this.slack = new SlackCredentials(workspaceTools)
    this.personalSecrets = new PersonalSecrets(config, store, box)
    this.secretSources = new SecretSources(config, store, box, [onePasswordSource()])
  }

  async turnBundle(session: Session, run: Run, harnessId: string, repositories: RepositoryWorkspaceContext,
    gateway: Awaited<ReturnType<GatewayCredentials["forTurn"]>>, slack: Awaited<ReturnType<SlackCredentials["forTurn"]>>,
    gatewayMcpToken: typeof gateway.gatewayMcpToken) {
    const userId = await runPrincipal(this.store, run)
    const { env, gitRelay, gitHubApiRelay, redactions } = await this.github.workspaceEnv(session, run, repositories)
    const secretsOf = userId && !await inheritedTaskScope(this.store, run) ? userId : undefined
    const personalSecrets = secretsOf ? await this.personalSecrets.read(secretsOf) : {}
    const hostedSecrets = secretsOf ? await this.personalSecrets.readHosted(secretsOf) : {}
    const { sessionSecret } = this.config
    const nativeStateKey = userId && sessionSecret !== DEFAULT_SESSION_SECRET && sessionSecret.length >= 32
      ? createHmac("sha256", sessionSecret)
        .update(JSON.stringify(["native-checkpoint-v1", session.id, userId, harnessId])).digest("base64url")
      : undefined
    return {
      credentials: {
        initiatorUserId: run.initiatorSource === "automation" ? `automation:${run.id}` : userId,
        nativeStateKey: seal(nativeStateKey), gitRelay, gitHubApiRelay,
        personalSecrets: Object.fromEntries(Object.entries(personalSecrets).map(([name, value]) => [name, new Secret(value)])),
        relayedSecrets: Object.fromEntries(Object.entries(hostedSecrets).map(([name, { host, value }]) => [name, { host, value: new Secret(value) }])),
        slackToken: seal(slack?.slackToken), slackScope: slack?.slackScope, slackOrigin: slack?.slackOrigin,
        gatewayBaseUrl: gateway.gatewayBaseUrl, gatewayApiKey: seal(gateway.gatewayApiKey),
        gatewayImageToken: seal(gateway.gatewayImageToken), gatewayScriptToken: seal(gateway.gatewayScriptToken),
        gatewayMcpToken: seal(gatewayMcpToken),
        gatewayServices: gateway.gatewayServices && {
          url: gateway.gatewayServices.url,
          token: new Secret(gateway.gatewayServices.token),
          available: gateway.gatewayServices.available.map(({ name, type, url, extra_hosts, allow, how_to_use, connect_url }) => ({
            name, type, url, hosts: extra_hosts, howToUse: how_to_use, connectUrl: connect_url ?? undefined,
            allow: allow.map(({ methods, paths, approval }) => ({ methods, paths, asks: approval === "required" })),
          })),
        },
        skills: gateway.skills && { ...gateway.skills, token: new Secret(gateway.skills.token), management: seal(gateway.skills.management) },
      },
      workspaceFiles: repositories.workspaceFiles,
      env,
      redactions: [...Object.values(personalSecrets), ...Object.values(hostedSecrets).map(({ value }) => value), ...redactions, ...(nativeStateKey ? [nativeStateKey] : [])],
    }
  }
}
