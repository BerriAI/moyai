import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { WebAPIPlatformError, type AppsManifestCreateArguments, type ConversationsListResponse, type UsersListResponse } from "@slack/web-api"
import {
  managerCallback, slackAppHome, slackCustomizeScope, slackEventsPath, slackManagedBotEvents, slackManagedBotScopes,
  slackManagedEventsUrl, slackManagerScopes, slackManifestReadScope, type Bot, type BotSlackAccess,
  type BotSlackDirectory, type BotSlackOption, type BotSlackSetup, type BotSlackStatus, type Session,
} from "@moyai/shared"
import type { AuthUser } from "../auth/auth.js"
import type { Store } from "../db/store.js"
import { canUseBot } from "../runtime/bot-access.js"
import { SecretBox, WorkspaceError } from "../workspace/messages.js"
import { localRoom } from "./access.js"
import { slackClient, slackTimeout } from "./client.js"
import { isLocalTeammate, localTeammate } from "./thread.js"
import type { SlackSettings, SlackWorkspace } from "./workspace.js"
import { avatarPng, avatarSignature, validAvatarSignature, type SlackAuthorship } from "./avatar.js"
import { botStore } from "../plugins/bots/store.js"

type Owner = Pick<AuthUser, "id" | "teamId">
type Manager = { token: string; linkId: string; manifestRead?: boolean }
type State = {
  nonce: string; expires: number; userId: string; linkId: string
  installation: string; botId: string; sessionId: string
  // Carried through Slack's approval so one click finishes the whole setup.
  install?: boolean
  name?: string
}
interface ManagedApp {
  appId: string
  signingSecret: string
  botToken?: string
  botUserId?: string
  name: string
  customName?: boolean
  // Original installations receive only app_mention until the owner upgrades.
  messagesEnabled?: boolean
  // Set once the app requests every scope file sharing needs.
  filesEnabled?: boolean
  // Set once the app requests the directory and reaction scopes (users:read, reactions:write).
  directoryEnabled?: boolean
  hasJoined?: boolean
  access?: BotSlackAccess
  manifestUrl?: string
  reinstall?: boolean
}

type Installation = { claim: string; expires: number; app: ManagedApp | null }
type InstallResult = { name: string; appId: string } | { url: string }

const claimPollInterval = 250
const purpose = "slack:manager-oauth"
const initialAccess: BotSlackAccess = { revision: null, audience: "shared", members: [], allowedChannels: [] }

export function managedConversation(botId: string, channel: string, threadTs?: string) {
  return `${botId}/${channel}/${threadTs ?? "dm"}`
}

// Permissions are added only when the owner approves an update.
const upgraded = (app: ManagedApp) => !!app.messagesEnabled && !!app.filesEnabled && !!app.directoryEnabled
// File sharing needs only its own scopes, not every later permission update.
const sharesFiles = (app?: ManagedApp | null) => !!app?.botToken && !!app.messagesEnabled && !!app.filesEnabled && !app.reinstall

function botManifest(name: string, requestUrl: string): AppsManifestCreateArguments["manifest"] {
  return {
    display_information: { name },
    features: {
      bot_user: { display_name: name, always_online: false },
      app_home: slackAppHome,
    },
    oauth_config: { scopes: { bot: [...slackManagedBotScopes] } },
    settings: { event_subscriptions: { request_url: requestUrl, bot_events: [...slackManagedBotEvents] } },
  }
}

export class ManagedApps {
  private migrations = new Map<string, Promise<InstallResult>>()

  constructor(
    private store: Store, private box: SecretBox, private workspace: SlackWorkspace, private publicUrl: string,
    private sessionSecret: string,
  ) {}

  private key(installation: string, botId: string) {
    return `slack:managed:${installation}:${botId}`
  }

  async get(installation: string, botId: string) {
    const state = await this.read(installation, botId)
    return state && "claim" in state ? state.app : state
  }

  // Slack's apps.managed.permissions.set is Enterprise-only and pre-install only.
  // The bot's own access setting decides who can use it in Slack, checked for the
  // linked sender at intake, execution and delivery. People added in Slack
  // before that was one setting keep their access until the owner removes them.
  async admit(settings: SlackSettings, app: ManagedApp, bot: Bot, user: { userId: string; teamId: string | null }, senderId: string) {
    if (bot.ownerId === user.userId) return true
    // Some owners limited a bot to themselves in Slack alone. That still holds.
    if (!settings.workspaceId || app.access?.audience === "owner") return false
    if (!app.access?.members.includes(senderId) && !await canUseBot(this.store, bot, user.userId, user.teamId)) return false
    // The bot's own app checks its own audience. An install predating
    // users:read, or one whose reinstall lags the flag, asks the workspace app
    // the same question instead.
    const own = !!(app.directoryEnabled && app.botToken)
    try {
      const reader = own ? slackClient(app.botToken!) : await this.workspace.botClient(settings.installation)
      return await localTeammate(reader, settings.workspaceId, senderId)
    } catch (error) {
      if (!own || !(error instanceof WebAPIPlatformError) || error.data.error !== "missing_scope") throw error
      return localTeammate(await this.workspace.botClient(settings.installation), settings.workspaceId, senderId)
    }
  }

  private async read(installation: string, botId: string) {
    const key = this.key(installation, botId)
    return this.box.open<ManagedApp | Installation>(key, await this.store.getGatewayGrant(key))
  }

  authorship(installation: string, bot?: Bot | null, app?: ManagedApp): SlackAuthorship | undefined {
    if (!bot?.enabled) return
    const signature = avatarSignature(this.sessionSecret, installation, bot)
    return { username: app?.customName ? app.name : bot.name, icon_url: `${this.publicUrl}${slackEventsPath}/avatar/${encodeURIComponent(bot.id)}.png?sig=${signature}` }
  }

  async delivery(installation: string, botId: string) {
    const app = await this.get(installation, botId)
    if (!app?.botToken) return
    const bot = await botStore(this.store).getBot(botId)
    return { token: app.botToken, author: this.authorship(installation, bot, app), filesEnabled: !!app.filesEnabled }
  }

  // Slack refused a file call despite our flags. Record it so the next repair
  // reinstalls and the owner UI shows the update prompt. A refusal from a token
  // the app no longer uses is stale news from before a repair; leave it alone.
  async fileScopesMissing(installation: string, botId: string, failedToken?: string) {
    const app = await this.get(installation, botId)
    if (!app?.botToken || (failedToken && app.botToken !== failedToken)) return
    await this.updateInstalled(installation, botId, app.appId, current => {
      if (failedToken && current.botToken !== failedToken) return
      current.filesEnabled = false
      current.reinstall = true
    }).catch(() => {})
  }

  // Moyai created this app and holds the owner's authorization, so a bot that
  // lacks the file scopes is upgraded in place instead of waiting for a manual
  // update. True only when the app ends up fully installed with file scopes.
  async repairFiles(installation: string, botId: string): Promise<boolean> {
    const settings = await this.workspace.current()
    if (settings?.installation !== installation || !settings.botToken || !settings.workspaceId
      || !this.publicUrl.startsWith("https://")) return false
    const bot = await botStore(this.store).getBot(botId)
    if (!bot?.enabled) return false
    const owner = await this.store.getUser(bot.ownerId)
    if (!owner || owner.disabled) return false
    const { grant, managerKey } = await this.manager(settings, { id: owner.id, teamId: owner.teamId })
    if (!grant?.manifestRead) return false
    const key = this.key(installation, botId)
    // An in-flight migration may not add scopes. Wait it out, then run our own
    // upgrade; install() returns without touching Slack when nothing is needed.
    await this.migrations.get(key)?.then(() => {}, () => {})
    // An app that already shares files is left alone. Its other missing
    // permissions wait for the owner's update and must not fail an upload.
    const installed = await this.get(installation, botId)
    if (installed && sharesFiles(installed) && !this.needsMigration(installed, botId)) return true
    let repair = this.migrations.get(key)
    if (!repair) {
      repair = this.install({ settings, bot, managerKey }, grant.token, { upgrade: true, waitForMigration: true })
        .finally(() => this.migrations.delete(key))
      this.migrations.set(key, repair)
    }
    const result = await repair.catch(() => null)
    if (!result || "url" in result) return false
    return sharesFiles(await this.get(installation, botId))
  }

  async avatar(botId: string, signature: unknown) {
    if (!/^bot-[a-f0-9-]+$/.test(botId) || typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature)) return
    const settings = await this.workspace.current()
    if (!settings?.botToken) return
    const { installation } = settings
    const bot = await botStore(this.store).getBot(botId)
    if (!bot?.enabled || !validAvatarSignature(signature, avatarSignature(this.sessionSecret, installation, bot))) return
    const app = await this.get(installation, botId)
    if (!app?.botToken) return
    return avatarPng(bot)
  }

  // Managed apps reuse the workspace's account link. Only this sender's
  // bot-specific thread may receive an answer. Never open a private bot chat.
  async authorize(session: Session, source: Record<string, string>) {
    const id = session.botId
    if (!id || session.isBotChat || session.taskKey || source.kind !== "slack" || source.ownerId || !source.channel) return
    if (source.delivery === "dm" ? !source.channel.startsWith("D") : !source.threadTs || source.channel.startsWith("D")) return
    const settings = await this.workspace.current()
    if (!settings?.botToken) return
    const { installation } = settings
    const app = await this.get(installation, id)
    if (!app?.botToken || app.botUserId !== source.botUserId) return
    const bot = await botStore(this.store).getBot(id)
    if (!bot?.enabled || bot.incognito || !await this.admit(settings, app, bot, session, source.senderId)) return
    const sender = await this.workspace.messages.linkedSender(installation, session, source.senderId)
    if (!sender || sender.linkId !== source.linkId || !await this.workspace.messages.ownsConversation(
      installation, source.senderId, managedConversation(id, source.channel, source.threadTs), session,
    )) return
    return { bot, sender, client: slackClient(app.botToken), installation }
  }

  // An archived bot does nothing in Slack, but its owner can still see and change who it is shared with.
  private async ownedBot(user: Owner, botId: string, { archived = false } = {}) {
    const bot = await botStore(this.store).getBot(botId)
    if (!bot || (!bot.enabled && !archived) || bot.ownerId !== user.id) throw new WorkspaceError("Bot unavailable.", 404)
    return bot
  }

  private async manager(settings: SlackSettings, user: Owner) {
    const sender = await this.workspace.messages.linkedSender(settings.installation, { userId: user.id, teamId: user.teamId })
    const managerKey = `slack:manager:${settings.installation}:${user.id}`
    const grant = this.box.open<Manager>(managerKey, await this.store.getGatewayGrant(managerKey))
    return { sender, managerKey, grant: grant && grant.linkId === sender?.linkId ? grant : undefined }
  }

  private needsMigration(app: ManagedApp, botId: string) {
    return app.reinstall || app.manifestUrl !== slackManagedEventsUrl(this.publicUrl, botId)
  }

  async status(user: Owner, botId: string, checkOnly = false): Promise<BotSlackStatus> {
    const bot = await this.ownedBot(user, botId, { archived: true })
    const settings = await this.workspace.current()
    if (!settings?.workspaceId || !settings.botToken) return { available: false, owner: true, name: null }
    const [state, { grant, sender, managerKey }] = await Promise.all([this.read(settings.installation, botId), this.manager(settings, user)])
    const app = state && "claim" in state ? state.app : state
    const claimed = !!(state && "claim" in state && state.expires > Date.now())
    const available = this.publicUrl.startsWith("https://")
    const key = this.key(settings.installation, botId)
    const reauthorize = !!app && this.needsMigration(app, botId)
    if (!checkOnly && bot.enabled && available && !claimed && reauthorize && !app.messagesEnabled && grant?.manifestRead && !this.migrations.has(key)) {
      void this.migrate({ settings, bot, managerKey }, grant.token).catch(() => {})
    }
    return {
      available, owner: true, appId: app?.botToken ? app.appId : null, reauthorize,
      migrating: claimed || this.migrations.has(key),
      workspace: settings.workspace, workspaceId: settings.workspaceId, redirectUrl: this.publicUrl + managerCallback,
      linked: !!sender, authorized: !!grant, name: app?.botToken ? app.name : null,
      needsUpdate: !!app?.botToken && (!upgraded(app) || reauthorize),
      hasJoined: !!app?.hasJoined,
      access: app?.botToken ? app.access ?? initialAccess : undefined,
    }
  }

  private async installed(user: Owner, botId: string, options?: { archived?: boolean }) {
    await this.ownedBot(user, botId, options)
    const settings = await this.workspace.current()
    if (!settings?.botToken || !settings.workspaceId) throw new WorkspaceError("Connect a Slack workspace first.", 409)
    const app = await this.get(settings.installation, botId)
    if (!app?.botToken) throw new WorkspaceError("Add this bot in Slack first.", 409)
    return { app, installation: settings.installation, workspaceId: settings.workspaceId, client: slackClient(app.botToken) }
  }

  async choices(user: Owner, botId: string, kind: BotSlackDirectory) {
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
          if (!member.id || member.id === sender.senderId || !isLocalTeammate(member, workspaceId)) continue
          items.push({ id: member.id, name: member.profile?.display_name || member.real_name || member.name || member.id })
        }
      }
    }
    return items.sort((a, b) => a.name.localeCompare(b.name))
  }

  // Sharing and channel joins can change while a worker is waiting for Slack.
  private updateInstalled(installation: string, botId: string, appId: string, update: (app: ManagedApp) => void) {
    const key = this.key(installation, botId)
    return this.store.updateGatewayGrant(key, async raw => {
      const state = this.box.open<ManagedApp | Installation>(key, raw)
      const current = state && "claim" in state ? state.app : state
      if (!current?.botToken || current.appId !== appId) {
        throw new WorkspaceError("Slack setup changed. Refresh and try again.", 409)
      }
      update(current)
      return this.box.seal(key, state && "claim" in state && state.expires > Date.now() ? state : current)
    })
  }

  async saveAccess(user: Owner, botId: string, changes: BotSlackAccess) {
    const { installation, app } = await this.installed(user, botId, { archived: true })
    const access = {
      revision: randomUUID(), audience: changes.audience,
      members: [...new Set(changes.members)], allowedChannels: [...new Set(changes.allowedChannels)],
    }
    await this.updateInstalled(installation, botId, app.appId, current => {
      if ((current.access?.revision ?? null) !== changes.revision) {
        throw new WorkspaceError("Slack settings changed. Refresh and try again.", 409)
      }
      current.access = access
    })
    return access
  }

  async join(user: Owner, botId: string, channel: string) {
    const { client, workspaceId, app, installation } = await this.installed(user, botId)
    if (!app.messagesEnabled || app.reinstall) throw new WorkspaceError("Update this bot in Slack first.", 409)
    const { channel: room } = await client.conversations.info({ channel })
    if (room?.id !== channel || !room.is_channel || room.is_private || !localRoom(room, workspaceId)) {
      throw new WorkspaceError("Choose a public channel in this workspace.", 403)
    }
    if (!room.is_member) {
      const joined = await client.conversations.join({ channel }).catch(() => null)
      if (joined?.channel?.id !== channel) throw new WorkspaceError(`Couldn’t join #${room.name ?? channel}. Try an invite in Slack.`)
    }
    if (app.hasJoined) return
    await this.updateInstalled(installation, botId, app.appId, current => { current.hasJoined = true })
  }

  private async context(user: Owner, botId: string, sessionId: string) {
    const session = await this.store.getSession(sessionId)
    const bot = await this.ownedBot(user, botId)
    if (bot.incognito) throw new WorkspaceError("Incognito bots don’t use Slack.", 409)
    if (!session?.isBotChat || session.botId !== botId
      || session.userId !== user.id || session.teamId !== user.teamId) throw new WorkspaceError("Bot unavailable.", 404)
    const settings = await this.workspace.current()
    if (!settings?.workspaceId || !settings.botToken || !this.publicUrl.startsWith("https://")) {
      throw new WorkspaceError("Ask an admin to connect Slack to Moyai first.")
    }
    const { sender, managerKey, grant } = await this.manager(settings, user)
    if (!sender) throw new WorkspaceError("Link your Slack account in Settings → Connections first.")
    return { bot, settings, sender, managerKey, grant }
  }

  async start(user: Owner, botId: string, sessionId: string, action?: BotSlackSetup["action"], name?: string):
    Promise<{ name: string; appId: string } | { url: string; cookie?: string }> {
    const ctx = await this.context(user, botId, sessionId)
    const { settings, sender, grant } = ctx
    const installed = await this.get(settings.installation, botId)
    if (!action && installed?.botToken && !this.needsMigration(installed, botId)) {
      return { name: installed.name, appId: installed.appId }
    }
    // Changing an installed app needs a permission older approvals lack. Ask
    // for it then, and carry on from the same click once it is approved.
    if (action === "install" && grant && (!installed || grant.manifestRead)) {
      return this.install(ctx, grant.token, { upgrade: true, name })
    }
    if (!action && grant) {
      if (!installed || !this.needsMigration(installed, botId)) return this.install(ctx, grant.token)
      if (grant.manifestRead) return this.migrate(ctx, grant.token)
    }
    const state: State = {
      nonce: randomUUID(), expires: Date.now() + 600_000, botId, sessionId, userId: user.id,
      installation: settings.installation, linkId: sender.linkId, ...(action === "install" && { install: true, name }),
    }
    const url = await this.workspace.installUrl(settings, state.nonce, {
      scopes: [], userScopes: slackManagerScopes, teamId: settings.workspaceId, redirectUri: this.publicUrl + managerCallback,
    })
    return { url, cookie: this.box.seal(purpose, state) }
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
    const auth = await slackClient().oauth.v2.access({
      client_id: settings.clientId, client_secret: settings.clientSecret, code, redirect_uri: this.publicUrl + managerCallback,
    }).catch(() => null)
    if (!auth?.authed_user?.access_token || auth.is_enterprise_install || auth.team?.id !== settings.workspaceId
      || auth.authed_user.id !== sender.senderId) throw new WorkspaceError("Authorize with your linked Slack account and workspace.")
    const token = auth.authed_user.access_token
    await this.store.updateGatewayGrant(managerKey, async () => this.box.seal(managerKey, {
      token, linkId: sender.linkId, manifestRead: auth.authed_user?.scope?.split(",").includes(slackManifestReadScope) === true,
    }))
    if (state.install) return { sessionId: state.sessionId, ...await this.install(ctx, token, { upgrade: true, name: state.name }) }
    const installed = await this.get(settings.installation, state.botId)
    const result = await (installed && this.needsMigration(installed, state.botId)
      ? this.migrate(ctx, token)
      : this.install(ctx, token))
    return { sessionId: state.sessionId, ...result }
  }

  private migrate(ctx: Pick<Awaited<ReturnType<ManagedApps["context"]>>, "settings" | "bot" | "managerKey">, token: string) {
    const key = this.key(ctx.settings.installation, ctx.bot.id)
    const running = this.migrations.get(key)
    if (running) return running
    const migration = this.install(ctx, token, { waitForMigration: true }).finally(() => this.migrations.delete(key))
    this.migrations.set(key, migration)
    return migration
  }

  private async install(
    { settings, bot, managerKey }: Pick<Awaited<ReturnType<ManagedApps["context"]>>, "settings" | "bot" | "managerKey">,
    token: string, { waitForMigration, upgrade, name }: { waitForMigration?: boolean; upgrade?: boolean; name?: string } = {},
  ): Promise<InstallResult> {
    const key = this.key(settings.installation, bot.id)
    const client = slackClient(token)
    // Reserve across replicas, but never hold a database transaction during Slack calls.
    const pending: Installation = { claim: randomUUID(), expires: 0, app: null }
    let migrate = false
    let waitUntil: number | undefined
    while (true) {
      let contended = false
      await this.store.updateGatewayGrant(key, async raw => {
        const current = this.box.open<ManagedApp | Installation>(key, raw)
        if (raw && !current) throw new WorkspaceError("Couldn’t read this bot’s Slack setup.")
        if (current && "claim" in current && current.expires > Date.now()) {
          if (!waitForMigration) throw new WorkspaceError("This bot is already being added to Slack. Try again shortly.", 409)
          waitUntil ??= current.expires + claimPollInterval
          contended = true
          return raw
        }
        pending.app = current && "claim" in current ? current.app : current
        migrate = !!(pending.app && this.needsMigration(pending.app, bot.id))
        if (pending.app?.botToken && !migrate && (!upgrade || upgraded(pending.app)) && (!name || name === pending.app.name)) {
          return current && "claim" in current ? this.box.seal(key, pending.app) : raw
        }
        pending.expires = Date.now() + 6 * slackTimeout
        return this.box.seal(key, pending)
      })
      if (!contended) break
      if (waitUntil !== undefined && Date.now() >= waitUntil) {
        throw new WorkspaceError("This bot’s Slack update is still running. Try again shortly.", 409)
      }
      await delay(claimPollInterval)
    }
    if (!pending.expires && pending.app) return { name: pending.app.name, appId: pending.app.appId }
    const save = (done: boolean) => this.store.updateGatewayGrant(key, async raw => {
      const current = this.box.open<Installation>(key, raw)
      if (current?.claim !== pending.claim) {
        throw new WorkspaceError("Slack setup changed. Try again.")
      }
      // Preserve owner edits and completed joins made under this claim.
      if (pending.app && current.app) {
        if (current.app.access) pending.app.access = current.app.access
        if (current.app.hasJoined) pending.app.hasJoined = true
      }
      if (!done) return this.box.seal(key, pending)
      return pending.app ? this.box.seal(key, pending.app) : null
    })
    try {
      const url = slackManagedEventsUrl(this.publicUrl, bot.id)
      if (!pending.app) {
        const displayName = name ?? Array.from(bot.name).slice(0, 35).join("").trim()
        const created = await client.apps.manifest.create({ manifest: botManifest(displayName, url) })
        if (!created.app_id || !created.credentials?.signing_secret) throw new Error()
        pending.app = {
          appId: created.app_id, signingSecret: created.credentials.signing_secret, name: displayName,
          customName: !!name, manifestUrl: url, messagesEnabled: true, filesEnabled: true, directoryEnabled: true,
        }
        await save(false)
      } else if (pending.app.manifestUrl !== url || (upgrade && !upgraded(pending.app)) || (name && name !== pending.app.name)) {
        const { manifest } = await client.apps.manifest.export({ app_id: pending.app.appId })
        if (!manifest?.display_information) throw new Error("Slack manifest unavailable")
        const events = manifest.settings?.event_subscriptions
        const scopes = manifest.oauth_config?.scopes?.bot ?? []
        // Automatic URL migrations preserve the original permissions. Only an
        // owner's explicit upgrade adds DMs, channel replies, channel joins and files.
        const addScopes = upgrade && !upgraded(pending.app)
        if (addScopes || name || events?.request_url !== url || !scopes.includes(slackCustomizeScope)) {
          const required = upgrade ? slackManagedBotScopes : [slackCustomizeScope]
          const subscriptions = { ...events, request_url: url }
          if (upgrade) {
            subscriptions.bot_events = [...new Set([...events?.bot_events ?? [], ...slackManagedBotEvents])]
            manifest.features ??= {}
            manifest.features.app_home = { ...manifest.features.app_home, ...slackAppHome }
          }
          if (name) {
            manifest.display_information.name = name
            manifest.features ??= {}
            manifest.features.bot_user = { ...manifest.features.bot_user, display_name: name }
          }
          // Persist before the write. If Slack applies it and the response is
          // lost, even a subsequent permissions_updated=false must reinstall.
          const mustReinstall = pending.app.reinstall || addScopes
          pending.app.reinstall = true
          await save(false)
          const updated = await client.apps.manifest.update({ app_id: pending.app.appId, manifest: {
            ...manifest,
            settings: { ...manifest.settings, event_subscriptions: subscriptions },
            oauth_config: { ...manifest.oauth_config, scopes: {
              ...manifest.oauth_config?.scopes, bot: [...new Set([...scopes, ...required])],
            } },
          } as Parameters<typeof client.apps.manifest.update>[0]["manifest"] })
          pending.app.reinstall = mustReinstall || updated.permissions_updated !== false
          if (upgrade) {
            pending.app.messagesEnabled = true
            pending.app.filesEnabled = true
            pending.app.directoryEnabled = true
          }
          if (name) {
            pending.app.name = name
            pending.app.customName = true
          }
        }
        pending.app.manifestUrl = url
        if (!pending.app.reinstall && pending.app.botToken) {
          await save(true)
          return { name: pending.app.name, appId: pending.app.appId }
        }
        await save(false)
      }
      const result = await client.apps.managedInstall({ app_id: pending.app.appId, team_id: settings.workspaceId })
      const botToken = result.api_access_tokens?.bot_access_token
      if (result.team_id !== settings.workspaceId || typeof botToken !== "string" || !botToken) throw new Error()
      const identity = await slackClient(botToken).auth.test()
      if (!identity.user_id || identity.team_id !== settings.workspaceId) throw new Error()
      pending.app = {
        ...pending.app, botToken, botUserId: identity.user_id, reinstall: false,
        access: pending.app.access ?? { ...initialAccess, revision: randomUUID() },
      }
      await save(true)
      if (migrate) console.info("Migrated managed Slack app", { botId: bot.id })
      return { name: pending.app.name, appId: pending.app.appId }
    } catch (error) {
      // Keep any created app for retries, even if the first database write failed.
      await save(true).catch(() => {})
      const reason = error instanceof WebAPIPlatformError ? error.data.error : undefined
      if (migrate) console.warn("Managed Slack app migration incomplete", { botId: bot.id })
      if (reason?.startsWith("app_approval_request_")) {
        if (migrate && error instanceof WebAPIPlatformError && "oauth_authorize_url" in error.data) {
          const candidate = error.data.oauth_authorize_url
          if (typeof candidate === "string") {
            const url = URL.parse(candidate)
            if (url?.origin === "https://slack.com" && url.pathname === "/oauth/v2/authorize") return { url: url.href }
          }
        }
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
