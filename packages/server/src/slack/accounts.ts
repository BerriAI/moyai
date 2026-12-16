import { createHash, randomBytes, randomUUID } from "node:crypto"
import { slackUserScopes } from "@moyai/shared"
import { WebClient } from "@slack/web-api"
import type { AuthUser } from "../auth/auth.js"
import type { Store } from "../db/store.js"
import { SignInRequired } from "../gateway/login.js"
import { WorkspaceError, type SecretBox, type WorkspaceMessages } from "../workspace/messages.js"
import type { LinkedAccount, LinkedSender, SenderAuthorization } from "../workspace/senders.js"
import type { SlackSettings } from "./workspace.js"

type User = Pick<AuthUser, "id" | "teamId" | "subject">
type Actor = Pick<LinkedAccount, "userId" | "teamId"> & { loginRevision?: string }
export type SlackBinding = Actor & {
  installation: string
  workspaceId: string
  senderId: string
  linkId: string
  scopes: string[]
}

interface PendingAuthorization {
  account: LinkedAccount
  revision: string
  state: string
  cookie: string
  allowTools: boolean
  expiresAt: number
  senderId?: string
  linkId?: string
}

export const slackClientOptions = { timeout: 10_000, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true }
export const accountCallback = "/api/integrations/slack/oauth/callback"
const reconnect = () => new WorkspaceError("Reconnect your Slack account in Integrations.", 409)

export async function revokeSlackAuthorization({ accessToken }: SenderAuthorization) {
  await new WebClient(accessToken, slackClientOptions).auth.revoke()
}

function pendingKey(installation: string, user: User) {
  const digest = createHash("sha256").update(JSON.stringify([user.id, user.teamId])).digest("hex")
  return `slack:user-oauth:${installation}:${digest}`
}

async function exchange(
  settings: SlackSettings,
  grant: { code: string; redirect_uri: string } | { refresh_token: string },
  expectedSender?: string,
) {
  const token = await new WebClient(undefined, slackClientOptions).oauth.v2.user.access({
    client_id: settings.clientId,
    client_secret: settings.clientSecret,
    grant_type: "code" in grant ? "authorization_code" : "refresh_token",
    ...grant,
  }).catch(() => null)
  const scopes = token?.scope?.split(/[,\s]+/).filter(Boolean) ?? []
  if (!token?.ok || !token.access_token || !token.user_id || token.team?.id !== settings.workspaceId
    || token.user_id === settings.botUserId || (expectedSender && token.user_id !== expectedSender)
    || !slackUserScopes.every(scope => scopes.includes(scope))) throw reconnect()
  const identity = await new WebClient(token.access_token, slackClientOptions).auth.test().catch(() => null)
  if (!identity?.ok || identity.bot_id || identity.team_id !== settings.workspaceId || identity.user_id !== token.user_id) {
    throw reconnect()
  }
  if (token.expires_in !== undefined && (!token.refresh_token || !(token.expires_in > 0))) throw reconnect()
  return {
    senderId: token.user_id,
    authorization: {
      displayName: identity.user,
      scopes,
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: token.expires_in ? Date.now() + token.expires_in * 1000 : undefined,
    },
  }
}

/** Unlike the workspace install, this flow never obtains or replaces a bot token. */
export class SlackAccounts {
  constructor(
    private readonly store: Store,
    private readonly box: SecretBox,
    private readonly messages: WorkspaceMessages,
    private readonly current: () => Promise<SlackSettings | null>,
    private readonly botToken: (installation: string) => Promise<string | null>,
    readonly redirectUrl: string,
  ) {}

  private async installed() {
    const settings = await this.current()
    if (!settings?.botToken || !settings.workspaceId) throw new WorkspaceError("Ask an admin to connect the Slack workspace.")
    return { ...settings, workspaceId: settings.workspaceId }
  }

  private async select(installation: string, actor: Actor, senderId?: string) {
    const links = await this.messages.links.find(installation, actor, senderId)
    // Older accounts may have used more than one DM code. Never guess which person should act.
    const authorized = links.filter(link => link.authorization)
    return authorized.length === 1 ? authorized[0] : links.length === 1 ? links[0] : null
  }

  private async active(link: LinkedSender, actor: Actor) {
    if (actor.loginRevision !== undefined && actor.loginRevision !== link.account.revision) return false
    if (!await this.messages.accountActive(link.account)) return false
    try {
      const account = await this.messages.resolveAccount({ id: actor.userId, teamId: actor.teamId })
      return account.revision === link.account.revision
    } catch (error) {
      if (error instanceof SignInRequired) return false
      throw error
    }
  }

  async status(installation: string, user: User) {
    const actor = { userId: user.id, teamId: user.teamId }
    const link = await this.select(installation, actor)
    if (!link) return { linked: false }
    const linked = await this.active(link, actor)
    return {
      linked,
      account: {
        senderId: link.senderId,
        revision: link.linkId,
        allowTools: linked && link.allowTools === true,
        displayName: link.authorization?.displayName,
        authorized: linked && Boolean(link.authorization),
      },
    }
  }

  async start(user: User, allowTools = false) {
    const settings = await this.installed()
    const account = await this.messages.resolveAccount(user)
    const link = await this.select(settings.installation, account)
    const key = pendingKey(settings.installation, user)
    const pending: PendingAuthorization = {
      account, revision: settings.revision, allowTools,
      state: randomBytes(24).toString("hex"), cookie: randomBytes(24).toString("hex"),
      expiresAt: Date.now() + 600_000,
      senderId: link?.senderId, linkId: link?.linkId,
    }
    await this.store.updateGatewayGrant(key, async () => this.box.seal(key, pending))
    const url = new URL("https://slack.com/oauth/v2_user/authorize")
    url.searchParams.set("client_id", settings.clientId)
    url.searchParams.set("scope", slackUserScopes.join(","))
    url.searchParams.set("team", settings.workspaceId)
    url.searchParams.set("redirect_uri", this.redirectUrl)
    url.searchParams.set("state", pending.state)
    return { url: url.toString(), stateCookie: pending.cookie }
  }

  async complete(user: User, code: string, state: string, cookie: string | undefined) {
    const settings = await this.installed()
    const key = pendingKey(settings.installation, user)
    let pending!: PendingAuthorization
    await this.store.updateGatewayGrant(key, async raw => {
      const saved = this.box.open<PendingAuthorization>(key, raw)
      if (!saved || saved.state !== state || saved.cookie !== cookie || saved.expiresAt <= Date.now()
        || saved.revision !== settings.revision || !code) throw reconnect()
      pending = saved
      return null
    })
    const { senderId, authorization } = await exchange(settings, { code, redirect_uri: this.redirectUrl }, pending.senderId)
    const account = await this.messages.resolveAccount(user)
    if (account.userId !== pending.account.userId || account.teamId !== pending.account.teamId
      || account.revision !== pending.account.revision || account.directoryId !== pending.account.directoryId
      || !await this.messages.accountActive(account)) throw reconnect()
    await this.messages.links.update(settings.installation, senderId, async current => {
      if (current?.linkId !== pending.linkId || (await this.current())?.revision !== settings.revision) throw reconnect()
      return {
        linkId: randomUUID(), account, authorization,
        allowTools: pending.allowTools,
      }
    })
  }

  async disconnect(installation: string) {
    await this.messages.links.disconnect(installation)
    for (const { key } of await this.store.listGatewayGrants(`slack:user-oauth:${installation}:`)) {
      await this.store.updateGatewayGrant(key, async () => null)
    }
  }

  async unlink(user: User, senderId: string, revision: string) {
    const settings = await this.installed()
    await this.messages.links.update(settings.installation, senderId, async current => {
      if (current?.account?.userId !== user.id || current.account.teamId !== user.teamId || current.linkId !== revision) throw reconnect()
      return null
    })
  }

  async revoked(installation: string, senderId: string) {
    await this.messages.links.update(installation, senderId, async current => {
      if (!current?.authorization) return current
      // A delayed event identifies only the user, so check if they have since reconnected.
      const client = new WebClient(current.authorization.accessToken, slackClientOptions)
      const live = await client.auth.test().catch(() => null)
      return live?.ok && live.user_id === senderId ? current : null
    })
  }

  async binding(actor: Actor, senderId?: string): Promise<SlackBinding | null> {
    const settings = await this.current()
    if (!settings?.botToken || !settings.workspaceId) return null
    const link = await this.select(settings.installation, actor, senderId)
    if (!link || !await this.active(link, actor)) return null
    return {
      installation: settings.installation, workspaceId: settings.workspaceId, senderId: link.senderId,
      userId: actor.userId, teamId: actor.teamId, loginRevision: link.account.revision,
      linkId: link.linkId, scopes: link.authorization?.scopes ?? [],
    }
  }

  async clients(binding: SlackBinding): Promise<{ bot: WebClient; user?: WebClient }> {
    const { installation, senderId } = binding
    const settings = await this.installed()
    if (settings.installation !== installation || settings.workspaceId !== binding.workspaceId) throw reconnect()
    const link = await this.select(installation, binding, senderId)
    if (!link || link.linkId !== binding.linkId || !await this.active(link, binding)) throw reconnect()
    const bot = await this.botToken(installation)
    if (!bot) throw reconnect()
    if (link.authorization?.expiresAt && Date.now() >= link.authorization.expiresAt - 300_000) {
      // Slack rotates refresh tokens. Only one replica may redeem each one.
      await this.messages.links.update(installation, senderId, async current => {
        if (current?.linkId !== link.linkId || !current.authorization) throw reconnect()
        const { refreshToken, expiresAt } = current.authorization
        if (!expiresAt || Date.now() < expiresAt - 300_000) return current
        if (!refreshToken) throw reconnect()
        const { authorization } = await exchange(settings, { refresh_token: refreshToken }, senderId)
        return { ...current, authorization }
      })
    }
    const latest = await this.select(installation, binding, senderId)
    if (!latest || latest.linkId !== link.linkId || !await this.active(latest, binding)
      || (await this.current())?.installation !== installation) throw reconnect()
    return {
      bot: new WebClient(bot, slackClientOptions),
      user: latest.authorization ? new WebClient(latest.authorization.accessToken, slackClientOptions) : undefined,
    }
  }
}
