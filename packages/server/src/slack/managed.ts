import { randomUUID } from "node:crypto"
import { WebClient, type AppsManifestCreateArguments, type ConversationsListResponse, type UsersListResponse } from "@slack/web-api"
import { managerCallback, slackManagerScopes, type BotSlackAccess, type BotSlackOption, type BotSlackStatus, type Session } from "@moyai/shared"
import type { AuthUser } from "../auth/auth.js"
import type { Store } from "../db/store.js"
import { SecretBox, WorkspaceError } from "../workspace/messages.js"
import { localRoom } from "./access.js"
import { localTeammate } from "./thread.js"
import type { SlackSettings, SlackWorkspace } from "./workspace.js"

type Owner = Pick<AuthUser, "id" | "teamId">
type Manager = { token: string; linkId: string }
type State = {
  nonce: string; expires: number; userId: string; linkId: string
  installation: string; botId: string; sessionId: string
  authorizeOnly?: boolean
}
interface ManagedApp {
  appId: string
  signingSecret: string
  botToken?: string
  botUserId?: string
  name: string
  // Original installations receive only app_mention until the owner upgrades.
  messagesEnabled?: boolean
  hasJoined?: boolean
  access?: BotSlackAccess
}

type Installation = { claim: string; expires: number; app: ManagedApp | null }

const options = { timeout: 10_000, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true }
const purpose = "slack:manager-oauth"
const initialAccess: BotSlackAccess = { revision: null, audience: "shared", members: [], allowedChannels: [] }

export function managedConversation(botId: string, channel: string, threadTs?: string) {
  return `${botId}/${channel}/${threadTs ?? "dm"}`
}

function botManifest(name: string, requestUrl: string): AppsManifestCreateArguments["manifest"] {
  return {
    display_information: { name },
    features: {
      bot_user: { display_name: name, always_online: false },
      app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false },
    },
    oauth_config: { scopes: { bot: [
      "app_mentions:read", "chat:write", "channels:read", "groups:read", "channels:join",
      "im:history", "channels:history", "groups:history",
    ] } },
    settings: { event_subscriptions: {
      request_url: requestUrl, bot_events: ["app_mention", "message.im", "message.channels", "message.groups"],
    } },
  }
}

export class ManagedApps {
  constructor(
    private store: Store, private box: SecretBox, private workspace: SlackWorkspace, private publicUrl: string,
  ) {}

  private key(installation: string, botId: string) {
    return `slack:managed:${installation}:${botId}`
  }

  async get(installation: string, botId: string) {
    const key = this.key(installation, botId)
    const state = this.box.open<ManagedApp | Installation>(key, await this.store.getGatewayGrant(key))
    return state && "claim" in state ? state.app : state
  }

  // Explicit shares grant Slack access only. The session always belongs to the
  // linked sender, never the bot owner's private chat or workspace credentials.
  private canMessage(app: ManagedApp, ownerId: string, userId: string, senderId: string) {
    return ownerId === userId || (app.access?.audience === "shared" && app.access.members.includes(senderId))
  }

  async admit(settings: SlackSettings, app: ManagedApp, ownerId: string, userId: string, senderId: string) {
    if (ownerId === userId) return true
    if (!settings.workspaceId || !this.canMessage(app, ownerId, userId, senderId)) return false
    return localTeammate(await this.workspace.botClient(settings.installation), settings.workspaceId, senderId)
  }

  async authorize(session: Session, source: Record<string, string>) {
    const id = session.botId
    if (!id || session.isBotChat || session.taskKey || source.kind !== "slack" || source.ownerId || !source.channel) return
    if (source.delivery === "dm" ? !source.channel.startsWith("D") : !source.threadTs || source.channel.startsWith("D")) return
    const settings = await this.workspace.current()
    if (!settings?.botToken) return
    const { installation } = settings
    const app = await this.get(installation, id)
    if (!app?.botToken || app.botUserId !== source.botUserId) return
    const bot = await this.store.getBot(id)
    if (!bot?.enabled || !this.canMessage(app, bot.ownerId, session.userId, source.senderId)) return
    const sender = await this.workspace.messages.linkedSender(installation, session, source.senderId)
    if (!sender || sender.linkId !== source.linkId || !await this.workspace.messages.ownsConversation(
      installation, source.senderId, managedConversation(id, source.channel, source.threadTs), session,
    )) return
    return { bot, sender, client: new WebClient(app.botToken, options), installation }
  }

  private async ownedBot(user: Owner, botId: string) {
    const bot = await this.store.getBot(botId)
    if (!bot?.enabled || bot.ownerId !== user.id) throw new WorkspaceError("Bot unavailable.", 404)
    return bot
  }

  private async manager(settings: SlackSettings, user: Owner) {
    const sender = await this.workspace.messages.linkedSender(settings.installation, { userId: user.id, teamId: user.teamId })
    const managerKey = `slack:manager:${settings.installation}:${user.id}`
    const grant = this.box.open<Manager>(managerKey, await this.store.getGatewayGrant(managerKey))
    return { sender, managerKey, token: grant && grant.linkId === sender?.linkId ? grant.token : undefined }
  }

  async status(user: Owner, botId: string): Promise<BotSlackStatus> {
    await this.ownedBot(user, botId)
    const settings = await this.workspace.current()
    if (!settings?.workspaceId || !settings.botToken) return { available: false, owner: true, name: null }
    const [app, manager] = await Promise.all([this.get(settings.installation, botId), this.manager(settings, user)])
    return {
      available: this.publicUrl.startsWith("https://"), owner: true,
      workspace: settings.workspace, workspaceId: settings.workspaceId, redirectUrl: this.publicUrl + managerCallback,
      linked: !!manager.sender, authorized: !!manager.token, name: app?.botToken ? app.name : null,
      needsUpdate: !!app?.botToken && !app.messagesEnabled,
      hasJoined: !!app?.hasJoined,
      access: app?.botToken ? app.access ?? initialAccess : undefined,
    }
  }

  private async installed(user: Owner, botId: string) {
    await this.ownedBot(user, botId)
    const settings = await this.workspace.current()
    if (!settings?.botToken || !settings.workspaceId) throw new WorkspaceError("Connect a Slack workspace first.", 409)
    const app = await this.get(settings.installation, botId)
    if (!app?.botToken || !app.messagesEnabled) throw new WorkspaceError("Add or update this bot in Slack first.", 409)
    return { app, installation: settings.installation, workspaceId: settings.workspaceId, client: new WebClient(app.botToken, options) }
  }

  async choices(user: Owner, botId: string, kind: "channels" | "members") {
    const { client, installation, workspaceId } = await this.installed(user, botId)
    const sender = await this.workspace.messages.linkedSender(installation, { userId: user.id, teamId: user.teamId })
    if (!sender) throw new WorkspaceError("Link your Slack account to browse this workspace.", 409)
    const items: BotSlackOption[] = []
    if (kind === "channels") {
      const pages: AsyncIterable<ConversationsListResponse> = client.paginate("conversations.list", {
        types: "public_channel", limit: 200, exclude_archived: true,
      })
      for await (const page of pages) {
        for (const room of page.channels ?? []) {
          if (room.id && room.name && !room.is_private && !room.is_shared && !room.is_ext_shared && !room.is_archived) {
            items.push({ id: room.id, name: room.name, joined: !!room.is_member })
          }
        }
      }
    } else {
      const directory = await this.workspace.botClient(installation)
      const pages: AsyncIterable<UsersListResponse> = directory.paginate("users.list", { limit: 200 })
      for await (const page of pages) {
        for (const member of page.members ?? []) {
          if (!member.id || member.id === sender.senderId || member.team_id !== workspaceId || member.deleted || member.is_bot || member.is_app_user
            || member.is_restricted || member.is_ultra_restricted || member.id === "USLACKBOT") continue
          items.push({ id: member.id, name: member.profile?.display_name || member.real_name || member.name || member.id })
        }
      }
    }
    return items.sort((a, b) => a.name.localeCompare(b.name))
  }

  async saveAccess(user: Owner, botId: string, changes: BotSlackAccess) {
    const { installation } = await this.installed(user, botId)
    const key = this.key(installation, botId)
    const access = {
      revision: randomUUID(), audience: changes.audience,
      members: [...new Set(changes.members)], allowedChannels: [...new Set(changes.allowedChannels)],
    }
    await this.store.updateGatewayGrant(key, async raw => {
      const current = this.box.open<ManagedApp | Installation>(key, raw)
      if (!current || "claim" in current || !current.botToken || !current.messagesEnabled
        || (current.access?.revision ?? null) !== changes.revision) {
        throw new WorkspaceError("Slack settings changed. Refresh and try again.", 409)
      }
      return this.box.seal(key, { ...current, access })
    })
    return access
  }

  async join(user: Owner, botId: string, channel: string) {
    const { client, workspaceId, app, installation } = await this.installed(user, botId)
    if (!app.access?.allowedChannels.includes(channel)) throw new WorkspaceError("Allow this channel before joining.", 403)
    const { channel: room } = await client.conversations.info({ channel })
    if (room?.id !== channel || !room.is_channel || room.is_private || !localRoom(room, workspaceId)) {
      throw new WorkspaceError("Choose a public channel in this workspace.", 403)
    }
    if (!room.is_member) {
      const current = await this.get(installation, botId)
      if (!current?.access?.allowedChannels.includes(channel)) throw new WorkspaceError("Channel access changed.", 409)
      const joined = await client.conversations.join({ channel }).catch(() => null)
      if (joined?.channel?.id !== channel) throw new WorkspaceError(`Couldn’t join #${room.name ?? channel}. Try an invite in Slack.`)
    }
    if (app.hasJoined) return
    const key = this.key(installation, botId)
    await this.store.updateGatewayGrant(key, async raw => {
      const active = this.box.open<ManagedApp | Installation>(key, raw)
      if (!active || "claim" in active || active.appId !== app.appId) return raw
      return this.box.seal(key, { ...active, hasJoined: true })
    })
  }

  private async context(user: Owner, botId: string, sessionId: string) {
    const session = await this.store.getSession(sessionId)
    const bot = await this.ownedBot(user, botId)
    if (!session?.isBotChat || session.botId !== botId
      || session.userId !== user.id || session.teamId !== user.teamId) throw new WorkspaceError("Bot unavailable.", 404)
    const settings = await this.workspace.current()
    if (!settings?.workspaceId || !settings.botToken || !this.publicUrl.startsWith("https://")) {
      throw new WorkspaceError("Ask an admin to connect Slack to Moyai first.")
    }
    const { sender, managerKey, token } = await this.manager(settings, user)
    if (!sender) throw new WorkspaceError("Link your Slack account in Integrations first.")
    return { bot, settings, sender, managerKey, token }
  }

  async start(user: Owner, botId: string, sessionId: string, action?: "authorize" | "install", name?: string):
    Promise<{ name: string } | { url: string; cookie: string }> {
    const ctx = await this.context(user, botId, sessionId)
    const { settings, sender, token } = ctx
    const installed = await this.get(settings.installation, botId)
    if (!action && installed?.botToken) return { name: installed.name }
    if (action !== "authorize" && token) return this.install(ctx, token, name)
    if (action === "install") throw new WorkspaceError("Authorize Slack first.", 409)
    const state: State = {
      nonce: randomUUID(), expires: Date.now() + 600_000, botId, sessionId, userId: user.id,
      installation: settings.installation, linkId: sender.linkId, authorizeOnly: action === "authorize",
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
    if (!state.authorizeOnly) await this.install(ctx, token)
    return state.sessionId
  }

  private async install({ settings, bot, managerKey }: Awaited<ReturnType<ManagedApps["context"]>>, token: string, requestedName?: string) {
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
      if (pending.app?.botToken && pending.app.messagesEnabled && (!requestedName || requestedName === pending.app.name)) return raw
      pending.expires = Date.now() + 6 * options.timeout
      return this.box.seal(key, pending)
    })
    if (!pending.expires && pending.app) return { name: pending.app.name }
    const save = (done: boolean) => this.store.updateGatewayGrant(key, async raw => {
      if (this.box.open<Installation>(key, raw)?.claim !== pending.claim) {
        throw new WorkspaceError("Slack setup changed. Try again.")
      }
      if (!done) return this.box.seal(key, pending)
      return pending.app ? this.box.seal(key, pending.app) : null
    })
    try {
      const name = requestedName ?? pending.app?.name ?? Array.from(bot.name).slice(0, 35).join("").trim()
      const manifest = botManifest(name, this.publicUrl + "/hooks/slack/bots/" + encodeURIComponent(bot.id))
      if (!pending.app) {
        const created = await client.apps.manifest.create({ manifest })
        if (!created.app_id || !created.credentials?.signing_secret) throw new Error()
        pending.app = { appId: created.app_id, signingSecret: created.credentials.signing_secret, name }
        // Persist the app before approval and make the callback signing key available.
        await save(false)
      } else {
        await client.apps.manifest.update({ app_id: pending.app.appId, manifest })
        pending.app.name = name
        if (pending.app.botToken && pending.app.messagesEnabled) {
          await save(true)
          return { name }
        }
      }
      const result = await client.apps.managedInstall({ app_id: pending.app.appId, team_id: settings.workspaceId })
      const botToken = result.api_access_tokens?.bot_access_token
      if (result.team_id !== settings.workspaceId || typeof botToken !== "string" || !botToken) throw new Error()
      const identity = await new WebClient(botToken, options).auth.test()
      if (!identity.user_id || identity.team_id !== settings.workspaceId) throw new Error()
      pending.app = {
        ...pending.app, botToken, botUserId: identity.user_id, messagesEnabled: true,
        access: pending.app.access ?? { ...initialAccess, revision: randomUUID() },
      }
      await save(true)
      return { name: pending.app.name }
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
