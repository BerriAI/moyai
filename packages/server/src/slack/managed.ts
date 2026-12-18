import { randomUUID } from "node:crypto"
import { WebClient } from "@slack/web-api"
import { managerCallback, slackManagerScopes, type Bot, type Session } from "@moyai/shared"
import type { AuthUser } from "../auth/auth.js"
import type { Store } from "../db/store.js"
import { SecretBox, WorkspaceError } from "../workspace/messages.js"
import { avatarPng, avatarSignature, validAvatarSignature, type SlackAuthorship } from "./avatar.js"
import type { SlackWorkspace } from "./workspace.js"

type Owner = Pick<AuthUser, "id" | "teamId">
type Manager = { token: string; linkId: string }
type State = {
  nonce: string; expires: number; userId: string; linkId: string
  installation: string; botId: string; sessionId: string
}
interface ManagedApp {
  appId: string
  signingSecret: string
  botToken?: string
  botUserId?: string
  name: string
}

type Installation = { claim: string; expires: number; app: ManagedApp | null }

const options = { timeout: 10_000, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true }
const purpose = "slack:manager-oauth"

export class ManagedApps {
  constructor(
    private store: Store, private box: SecretBox, private workspace: SlackWorkspace, private publicUrl: string,
    private sessionSecret: string,
  ) {}

  private key(installation: string, botId: string) {
    return `slack:managed:${installation}:${botId}`
  }

  async get(installation: string, botId: string) {
    const key = this.key(installation, botId)
    const state = this.box.open<ManagedApp | Installation>(key, await this.store.getGatewayGrant(key))
    return state && "claim" in state ? state.app : state
  }

  authorship(installation: string, bot?: Bot | null): SlackAuthorship | undefined {
    if (!bot?.enabled) return
    const signature = avatarSignature(this.sessionSecret, installation, bot)
    return { username: bot.name, icon_url: `${this.publicUrl}/hooks/slack/events/avatar/${encodeURIComponent(bot.id)}.png?sig=${signature}` }
  }

  async delivery(installation: string, botId: string) {
    const app = await this.get(installation, botId)
    if (!app?.botToken) return
    const bot = await this.store.getBot(botId)
    return { token: app.botToken, author: this.authorship(installation, bot) }
  }

  async avatar(botId: string, signature: unknown) {
    if (!/^bot-[a-f0-9-]+$/.test(botId) || typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature)) return
    const settings = await this.workspace.current()
    if (!settings?.botToken) return
    const { installation } = settings
    const bot = await this.store.getBot(botId)
    if (!bot?.enabled || !validAvatarSignature(signature, avatarSignature(this.sessionSecret, installation, bot))) return
    const app = await this.get(installation, botId)
    if (!app?.botToken) return
    return avatarPng(bot)
  }

  // Managed apps reuse the workspace's account link. Only this sender's
  // bot-specific thread may receive an answer. Never open a private bot chat.
  async authorize(session: Session, source: Record<string, string>) {
    const id = session.botId
    if (!id || session.isBotChat || session.taskKey || source.kind !== "slack" || !source.threadTs || source.ownerId) return
    const settings = await this.workspace.current()
    if (!settings?.botToken) return
    const { installation } = settings
    const app = await this.get(installation, id)
    if (!app?.botToken || app.botUserId !== source.botUserId) return
    const bot = await this.store.getBot(id)
    if (!bot?.enabled || bot.ownerId !== session.userId) return
    const sender = await this.workspace.messages.linkedSender(installation, session, source.senderId)
    if (!sender || sender.linkId !== source.linkId || !await this.workspace.messages.ownsConversation(
      installation, source.senderId, `${id}/${source.channel}/${source.threadTs}`, session,
    )) return
    return { bot, sender, client: new WebClient(app.botToken, options), installation }
  }

  async status(user: Owner, botId: string) {
    const bot = await this.store.getBot(botId)
    if (!bot?.enabled || bot.ownerId !== user.id) throw new WorkspaceError("Bot unavailable.", 404)
    const settings = await this.workspace.current()
    const app = settings && await this.get(settings.installation, botId)
    return { available: !!(settings?.workspaceId && settings.botToken && this.publicUrl.startsWith("https://")),
      owner: bot.ownerId === user.id, name: app?.botToken ? app.name : null, appId: app?.botToken ? app.appId : null }
  }

  private async context(user: Owner, botId: string, sessionId: string) {
    const session = await this.store.getSession(sessionId)
    const bot = await this.store.getBot(botId)
    if (!bot?.enabled || bot.ownerId !== user.id || !session?.isBotChat || session.botId !== botId
      || session.userId !== user.id || session.teamId !== user.teamId) throw new WorkspaceError("Bot unavailable.", 404)
    const settings = await this.workspace.current()
    if (!settings?.workspaceId || !settings.botToken || !this.publicUrl.startsWith("https://")) {
      throw new WorkspaceError("Ask an admin to connect Slack to Moyai first.")
    }
    const sender = await this.workspace.messages.linkedSender(settings.installation, { userId: user.id, teamId: user.teamId })
    if (!sender) throw new WorkspaceError("Link your Slack account in Integrations first.")
    const managerKey = `slack:manager:${settings.installation}:${user.id}`
    return { bot, settings, sender, managerKey }
  }

  async start(user: Owner, botId: string, sessionId: string): Promise<{ name: string; appId: string } | { url: string; cookie: string }> {
    const ctx = await this.context(user, botId, sessionId)
    const { settings, sender, managerKey } = ctx
    const installed = await this.get(settings.installation, botId)
    if (installed?.botToken) return { name: installed.name, appId: installed.appId }
    const manager = this.box.open<Manager>(managerKey, await this.store.getGatewayGrant(managerKey))
    if (manager?.linkId === sender.linkId) {
      return this.install(ctx, manager.token)
    }
    const state: State = {
      nonce: randomUUID(), expires: Date.now() + 600_000, botId, sessionId, userId: user.id,
      installation: settings.installation, linkId: sender.linkId,
    }
    const url = new URL("https://slack.com/oauth/v2/authorize")
    url.search = new URLSearchParams({
      client_id: settings.clientId, team: settings.workspaceId!, redirect_uri: this.publicUrl + managerCallback,
      user_scope: slackManagerScopes.join(","), state: state.nonce,
    }).toString()
    return { url: url.href, cookie: this.box.seal(purpose, state) }
  }

  returnSession(user: Owner, cookie?: string) {
    const state = this.box.open<State>(purpose, cookie)
    return state?.userId === user.id ? state.sessionId : undefined
  }

  async complete(user: Owner, code: string, nonce: string, cookie?: string) {
    const state = this.box.open<State>(purpose, cookie)
    if (!state || !code || state.userId !== user.id || state.nonce !== nonce || state.expires < Date.now()) {
      throw new WorkspaceError("Slack authorization expired. Select Add to Slack again.")
    }
    const ctx = await this.context(user, state.botId, state.sessionId)
    const { sender, settings, managerKey } = ctx
    if (state.linkId !== sender.linkId || state.installation !== settings.installation) {
      throw new WorkspaceError("Your Slack connection changed. Try again.")
    }
    const auth = await new WebClient(undefined, options).oauth.v2.access({
      client_id: settings.clientId, client_secret: settings.clientSecret, code, redirect_uri: this.publicUrl + managerCallback,
    }).catch(() => null)
    if (!auth?.authed_user?.access_token || auth.is_enterprise_install || auth.team?.id !== settings.workspaceId
      || auth.authed_user.id !== sender.senderId) throw new WorkspaceError("Authorize with your linked Slack account and workspace.")
    const token = auth.authed_user.access_token
    await this.store.updateGatewayGrant(managerKey, async () => this.box.seal(managerKey, { token, linkId: sender.linkId }))
    await this.install(ctx, token)
    return state.sessionId
  }

  private async install({ settings, bot, managerKey }: Awaited<ReturnType<ManagedApps["context"]>>, token: string) {
    const key = this.key(settings.installation, bot.id)
    const client = new WebClient(token, options)
    // Reserve across replicas, but never hold a database transaction during Slack calls.
    const pending: Installation = { claim: randomUUID(), expires: 0, app: null }
    await this.store.updateGatewayGrant(key, async raw => {
      const current = this.box.open<ManagedApp | Installation>(key, raw)
      if (raw && !current) throw new WorkspaceError("Couldn’t read this bot’s Slack setup.")
      if (current && "claim" in current && current.expires > Date.now()) {
        throw new WorkspaceError("This bot is already being added to Slack. Try again shortly.", 409)
      }
      pending.app = current && "claim" in current ? current.app : current
      if (pending.app?.botToken) return raw
      pending.expires = Date.now() + 6 * options.timeout
      return this.box.seal(key, pending)
    })
    if (pending.app?.botToken) return { name: pending.app.name, appId: pending.app.appId }
    const save = (done: boolean) => this.store.updateGatewayGrant(key, async raw => {
      if (this.box.open<Installation>(key, raw)?.claim !== pending.claim) {
        throw new WorkspaceError("Slack setup changed. Try again.")
      }
      if (!done) return this.box.seal(key, pending)
      return pending.app ? this.box.seal(key, pending.app) : null
    })
    try {
      if (!pending.app) {
        const name = Array.from(bot.name).slice(0, 35).join("").trim()
        const created = await client.apps.manifest.create({ manifest: {
          display_information: { name },
          features: { bot_user: { display_name: name, always_online: false } },
          oauth_config: { scopes: { bot: ["app_mentions:read", "chat:write", "channels:read", "groups:read", "chat:write.customize"] } },
          settings: { event_subscriptions: {
            request_url: this.publicUrl + "/hooks/slack/events?bot=" + encodeURIComponent(bot.id), bot_events: ["app_mention"],
          } },
        } })
        if (!created.app_id || !created.credentials?.signing_secret) throw new Error()
        pending.app = { appId: created.app_id, signingSecret: created.credentials.signing_secret, name }
        // Persist the app before approval and make the callback signing key available.
        await save(false)
      }
      const result = await client.apps.managedInstall({ app_id: pending.app.appId, team_id: settings.workspaceId })
      const botToken = result.api_access_tokens?.bot_access_token
      if (result.team_id !== settings.workspaceId || typeof botToken !== "string" || !botToken) throw new Error()
      const identity = await new WebClient(botToken, options).auth.test()
      if (!identity.user_id || identity.team_id !== settings.workspaceId) throw new Error()
      pending.app = { ...pending.app, botToken, botUserId: identity.user_id }
      await save(true)
      return { name: pending.app.name, appId: pending.app.appId }
    } catch (error) {
      // Keep any created app for retries, even if the first database write failed.
      await save(true).catch(() => {})
      const reason = (error as { data?: { error?: string } })?.data?.error
      if (reason?.startsWith("app_approval_request_")) {
        throw new WorkspaceError("Slack requires admin approval. Ask your admin to approve this app, then try again.")
      }
      if (["invalid_auth", "token_expired", "token_revoked", "missing_scope"].includes(reason ?? "")) {
        await this.store.updateGatewayGrant(managerKey, async raw =>
          this.box.open<Manager>(managerKey, raw)?.token === token ? null : raw)
        throw new WorkspaceError("Reconnect Slack with permission to create and install apps.")
      }
      throw new WorkspaceError("Couldn’t install this bot in Slack. Check the app name and workspace permissions.")
    }
  }
}
