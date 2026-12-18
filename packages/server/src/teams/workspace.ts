import { randomUUID } from "node:crypto"
import { MessageActivityInput, TypingActivityInput, type Activity } from "@microsoft/teams.api"
import type { Run, Session, WorkspaceThreadPage } from "@moyai/shared"
import type { AuthUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { WorkspaceTools } from "../runtime/lifecycle.js"
import { SessionCommands, type CommandSessions, type ModelCatalog } from "../workspace/commands.js"
import type { ReplyTarget } from "../workspace/delivery-reply.js"
import { WorkspaceInbox, type Admission, type WorkspaceRequest } from "../workspace/inbox.js"
import { assertWorkspaceEncryptionSecret, invalidProfileLink, linkConfirmation, SecretBox, WorkspaceAccessRevoked, WorkspaceError, WorkspaceMessages, type SenderLogin } from "../workspace/messages.js"
import { WorkspaceNotices } from "../workspace/notices.js"
import { SessionProfiles } from "../workspace/profiles.js"
import { WorkspaceSteering } from "../workspace/steering.js"
import { WorkspaceThreads } from "../workspace/threads.js"
import type { App, IFilesAccessor } from "@microsoft/teams.apps"
import { fileInputs, readFileInput } from "./files.js"
import type { AdaptiveCard } from "@microsoft/teams.cards"
import { channelHistory } from "./history.js"
import { pickerCard, teamsApp, teamsRequest, type TeamsSettings } from "./bot.js"

function httpStatus(error: unknown) {
  return error instanceof Error && "status" in error ? Number(error.status) : 0
}

async function sendDirect(bot: App, senderId: string, text: string, serviceUrl?: string) {
  const api = serviceUrl ? bot.api.clone({ serviceUrl }) : bot.api
  const dm = await api.conversations.create({ members: [{ id: senderId, role: "user" }], tenantId: bot.credentials?.tenantId })
  return (await bot.send(dm.id, new MessageActivityInput(text).withTextFormat("markdown"), { serviceUrl })).id
}

const settingsKey = "teams:workspace"
const linkPurpose = "teams:profile-link"
const inputPurpose = "teams:run-inputs"

export class TeamsWorkspace {
  readonly messages: WorkspaceMessages
  readonly steering: WorkspaceSteering
  private readonly threads: WorkspaceThreads
  private readonly inbox: WorkspaceInbox
  private readonly notices: WorkspaceNotices
  private readonly commands: SessionCommands
  private readonly box: SecretBox
  private readonly abort = new AbortController()
  private timer?: NodeJS.Timeout
  private cached?: { revision: string; app: ReturnType<typeof teamsApp> }

  constructor(
    private readonly store: Store,
    private readonly config: Pick<AppConfig, "sessionSecret" | "publicUrl" | "defaultModel">,
    sessions: CommandSessions, login?: SenderLogin, isActive?: (id: string) => Promise<boolean>, models?: ModelCatalog,
  ) {
    this.box = new SecretBox(config.sessionSecret)
    this.messages = new WorkspaceMessages({ id: "teams", name: "Teams" }, store, config, sessions, login, isActive, models)
    this.threads = new WorkspaceThreads(store, this.box, this.messages)
    this.commands = new SessionCommands(store, this.messages, this.threads, sessions, id => this.sessionLink(id),
      models, new SessionProfiles(store, this.box, "teams"))
    this.steering = new WorkspaceSteering(store, this.box, this.messages, this.threads, this.members.bind(this), this.commands)
    this.notices = new WorkspaceNotices(store, this.box, this, this.notifyRequester.bind(this))
    this.inbox = new WorkspaceInbox(store, this.box, this.abort.signal, this.dispatch.bind(this), "teams")
  }

  private decode(raw: string | null) {
    const settings = this.box.open<TeamsSettings>(settingsKey, raw)
    if (raw && !settings) throw new WorkspaceError("Could not decrypt Teams settings. Check MOYAI_SESSION_SECRET.", 503)
    return settings
  }

  async current() {
    return this.decode(await this.store.getGatewayGrant(settingsKey))
  }

  async status() {
    const settings = await this.current()
    return { revision: settings?.revision ?? null, clientId: settings?.clientId, tenantId: settings?.tenantId,
      endpoint: new URL("/hooks/teams/messages", this.config.publicUrl).href }
  }

  async save(revision: string | null, creds: Pick<TeamsSettings, "clientId" | "clientSecret" | "tenantId"> | null) {
    assertWorkspaceEncryptionSecret(this.config.sessionSecret)
    const next: TeamsSettings | null = creds && { ...creds, installation: randomUUID(), revision: randomUUID() }
    if (next && !await teamsApp(next).tokenProvider.getAppToken().catch(() => null)) {
      throw new WorkspaceError("Microsoft could not verify this bot. Check the tenant ID, app ID and secret value.")
    }
    await this.store.updateGatewayGrant(settingsKey, async raw => {
      const prior = this.decode(raw)
      if ((prior?.revision ?? null) !== revision) throw new WorkspaceError("Teams settings changed. Refresh and retry.", 409)
      if (!next) return null
      if (prior?.clientId === next.clientId && prior.tenantId === next.tenantId) next.installation = prior.installation
      return this.box.seal(settingsKey, next)
    })
    this.cached = undefined
    return this.status()
  }

  private async client(settings: TeamsSettings) {
    if (this.cached?.revision === settings.revision) return this.cached.app
    const app = teamsApp(settings, (activity, files) => this.receive(settings, activity, files))
    await app.initialize()
    this.cached = { revision: settings.revision, app }
    return app
  }

  async webhook(authorization: string, body: unknown) {
    const settings = await this.current()
    if (!settings) return { status: 401 }
    const app = await this.client(settings)
    return app.server.handleRequest({ headers: { authorization }, body })
  }

  private async receive(settings: TeamsSettings, activity: Activity, files: IFilesAccessor) {
    const attached = activity.type === "message" && activity.attachments?.length ? await files.list() : []
    const request = teamsRequest(settings, activity, this.box, !!attached.length)
    if (!request || (await this.current())?.revision !== settings.revision) return
    const { installation, channel, ts, threadTs, userId, isChannelReply } = request
    const changed = activity.type !== "message"
    if (changed) await this.inbox.cancel(installation, channel, ts)
    if (threadTs) {
      const event = `${channel}:${ts}:${activity.type}:${activity.timestamp ?? ""}`
      await this.threads.changed(installation, channel, threadTs, ts, event, activity.type === "messageDelete", changed)
    }
    if (changed) return
    const linkId = await this.messages.profileId(installation, userId)
    if (request.selection && request.selection.linkId !== linkId) return
    if (isChannelReply && (!linkId || !threadTs || (!await this.inbox.starting(installation, channel, threadTs)
      && !await this.threads.active(installation, channel, threadTs)))) return
    if (attached.length) request.message.inputs = fileInputs(this.box, request, attached)
    await this.inbox.receive(request, linkId, isChannelReply && await this.steering.ignoresReply(request))
  }

  private async bot(installation: string) {
    const settings = await this.current()
    if (settings?.installation !== installation) throw new WorkspaceAccessRevoked()
    return this.client(settings)
  }

  private async members(installation: string, tenantId: string, channel: string, ...ids: string[]) {
    const app = await this.bot(installation)
    try {
      const members = await Promise.all(ids.map(id => app.api.conversations.members(channel).getById(id)))
      return members.every((member, index) => member.id === ids[index] && member.tenantId === tenantId
        && member.aadObjectId && (member.userRole ? ["user", "member", "owner"].includes(member.userRole.toLowerCase())
          : ids.length === 1))
    } catch (error) {
      if ([403, 404].includes(httpStatus(error))) return false
      throw error
    }
  }

  async authorizeTurn(session: Session, run: Run, source: Record<string, string>, interactive = false, revision?: string) {
    const settings = await this.current()
    const { senderId, ownerId, linkId, channel, threadTs, delivery } = source
    const owner = ownerId ?? senderId
    if (!settings || source.kind !== "teams" || source.botUserId !== `28:${settings.clientId}` || !owner || !channel
      || session.botId || session.status === "archived" || run.sessionId !== session.id) return false
    const { installation, tenantId } = settings
    if (delivery === "thread" && threadTs) {
      if (!await this.members(installation, tenantId, channel, owner)) return false
      const speakers = await this.steering.participants(run.id)
      if (ownerId) speakers.push(source)
      for (const speaker of speakers) {
        if (!speaker || !await this.steering.authorized(installation, tenantId, session, speaker)) return false
      }
    } else if (delivery !== "dm" || threadTs || ownerId) return false
    const profile = await this.messages.profile(installation, owner)
    if (!profile || profile.linkId !== linkId || (revision && revision !== profile.account.revision)
      || (interactive && !(threadTs ? profile.allowChannelTools : profile.allowTools))) return false
    return this.messages.ownsConversation(installation, owner, threadTs ? `${channel}:${threadTs}` : channel, session)
  }

  readonly forTurn: WorkspaceTools = async (session, run, actor, source) => {
    if (actor.userId !== session.userId || actor.teamId !== session.teamId || !await this.authorizeTurn(
      session, run, source as Record<string, string>, actor.interactive, actor.loginRevision ?? undefined,
    ).catch(() => false)) throw new WorkspaceAccessRevoked()
    return {
      teamsInputToken: this.box.seal(inputPurpose, { runId: run.id, writerEpoch: session.writerEpoch, sandboxId: session.sandboxId }),
      instructions: "Reply in the originating Microsoft Teams conversation. Use authorized Gateway connectors for other requests.",
    }
  }

  async attachment(token: string, messageId: string, fileId: string, signal: AbortSignal) {
    const grant = this.box.open<{ runId: string; writerEpoch: number; sandboxId: string }>(inputPurpose, token)
    if (!grant?.sandboxId) return
    const { runId, writerEpoch, sandboxId } = grant
    const authorizedSource = async () => {
      const run = await this.store.getRun(runId)
      if (!run || run.status !== "running" || run.finishedAt || run.writerEpoch !== writerEpoch || run.sandboxId !== sandboxId) return
      const session = await this.store.getSession(run.sessionId)
      if (!session || session.writerEpoch !== writerEpoch || session.sandboxId !== sandboxId) return
      const source = (await this.store.turnStart(run.sessionId, runId))?.source as Record<string, string> | undefined
      if (source && await this.authorizeTurn(session, run, source)) return source
    }
    const source = await authorizedSource()
    if (!source) return
    const settings = await this.current()
    if (!settings) return
    const app = await this.bot(settings.installation)
    const file = await readFileInput(this.box, app, settings.installation, source, messageId, fileId, signal)
    if (file && await authorizedSource()) return file
  }

  private sessionLink(id: string) {
    return `[Open in Moyai](${new URL(`/sessions/${encodeURIComponent(id)}`, this.config.publicUrl)})`
  }

  private async send(installation: string, target: ReplyTarget, text: string, privateReply: boolean, card?: AdaptiveCard) {
    const bot = await this.bot(installation)
    const message = new MessageActivityInput(text).withTextFormat("markdown")
    if (card) message.addCard("adaptive", card)
    const options = { serviceUrl: target.serviceUrl }
    if (!target.threadTs) return (await bot.send(target.channel, message, options)).id
    if (privateReply) message.withRecipient({ id: target.senderId, role: "user" }, true)
    try {
      return (await bot.reply(target.channel, target.threadTs, message, options)).id
    } catch (error) {
      // Some clients only support private notifications in a personal chat.
      if (!privateReply || ![400, 403, 404, 405].includes(httpStatus(error))) throw error
      return sendDirect(bot, target.senderId, text, target.serviceUrl)
    }
  }

  async prepareReply(installation: string, sessionId: string) {
    return (target: ReplyTarget, text: string) => this.send(installation, target, `${text}\n\n${this.sessionLink(sessionId)}`, false)
  }

  private async notifyRequester(installation: string, target: ReplyTarget, text: string, sessionId?: string) {
    await this.send(installation, target, sessionId ? `${text} ${this.sessionLink(sessionId)}` : text, true)
  }

  private async offerLink(request: WorkspaceRequest, admission: Admission, target: ReplyTarget) {
    const { installation, userId, ts, message } = request
    const resume = this.commands.canResume(request)
    let linked = false
    const pending = await this.messages.issueProfileLink(installation, userId, Date.now() + 300_000, {
      onLinked: () => { linked = true },
      ts, messageId: resume ? message.id : undefined, reserve: (tx, link) => admission.reserve(tx, link, resume),
    })
    if (!pending) return linked && resume ? "linked" as const : undefined
    const url = new URL(this.config.publicUrl)
    url.hash = "teams_profile_link=" + this.box.seal(linkPurpose, { ...pending, installation, userId, displayName: message.metadata.displayName })
    try {
      await this.notifyRequester(installation, target, `[Link your Teams profile to Moyai](${url}) within five minutes. ` +
        (resume ? "I’ll pick up your latest request." : "Send your command again after linking."))
    } catch (error) {
      await admission.withdrawOffer(pending.nonce)
      throw error
    }
  }

  async confirmProfileLink(token: string, user?: AuthUser, allowTools = false) {
    const data = this.box.open<{ installation: string; userId: string; displayName?: string; nonce: string }>(linkPurpose, token)
    if (!data || (await this.current())?.installation !== data.installation) throw invalidProfileLink("Teams")
    const { installation, userId, nonce, displayName } = data
    const resuming = await this.messages.confirmProfileLink(installation, userId, nonce, user, allowTools,
      (tx, messageId, linkId) => this.inbox.resume(tx, installation, messageId, nonce, linkId))
    if (user) this.announceLink(installation, userId)
    return { userId, displayName, workspace: "Microsoft Teams", resuming }
  }

  announceLink(installation: string, senderId: string, reason: "link" | "sign-in" = "link") {
    void this.bot(installation).then(bot => sendDirect(bot, senderId, linkConfirmation(reason)))
      .catch(() => console.warn("Teams link confirmation failed"))
  }

  async sessionIds(user: AuthUser) {
    const settings = await this.current()
    if (!settings) return []
    return (await this.messages.conversations(settings.installation, user)).map(row => row.sessionId)
  }

  async sessionThread(user: AuthUser, id: string): Promise<WorkspaceThreadPage> {
    const missing = () => new WorkspaceError("Teams thread unavailable.", 404)
    const settings = await this.current()
    if (!settings) throw missing()
    const { installation, clientId, tenantId } = settings
    const binding = (await this.messages.conversations(installation, user)).find(row => row.sessionId === id)
    if (!binding?.thread) throw missing()
    const { senderId, thread: { channel, threadTs, team, aadObjectId } } = binding
    const base = { provider: "teams" as const, channel, threadTs, senderId, botUserId: `28:${clientId}` }
    // DMs can contain one-time account links. Only display the user's session events there.
    if (!team || !threadTs) return { ...base, messages: [] }
    if (!await this.members(installation, tenantId, channel, senderId)) throw missing()
    const messages = await channelHistory(await this.bot(installation), team, channel, threadTs)
    const session = await this.store.getSession(id)
    if (!session || session.userId !== user.id || session.teamId !== user.teamId || session.status === "archived"
      || (await this.current())?.installation !== installation
      || !await this.messages.ownsConversation(installation, senderId, binding.conversationId, session)) throw missing()
    for (const message of messages) if (message.senderId === aadObjectId) message.senderId = senderId
    return { ...base, messages }
  }

  private async dispatch(request: WorkspaceRequest, admission: Admission) {
    const settings = await this.current()
    const { installation, channel, threadTs, ts, userId, direct, isChannelReply, message } = request
    if (settings?.installation !== installation) return
    const target = { channel, threadTs, senderId: userId, serviceUrl: request.serviceUrl }
    if (!direct && !await this.members(installation, settings.tenantId, channel, userId)) return
    const team = typeof message.metadata.team === "string" ? message.metadata.team : undefined
    const thread = { team, channel, threadTs, aadObjectId: String(message.metadata.aadObjectId) }
    const result = await this.messages.handle(installation, {
      ...this.threads.context(request, admission, settings.tenantId, `28:${settings.clientId}`,
        this.steering, this.notices, this.abort.signal),
      conversation: { id: threadTs ? `${channel}:${threadTs}` : channel, thread },
      profileLinkRefresh: admission.resumed ? "resumed" : admission.linkId === null && this.commands.canResume(request) ? "unlinked" : undefined,
      isCurrentInstallation: async () => (await this.current())?.installation === installation && await admission.current()
        && (!isChannelReply || !await this.steering.ignoresReply(request)),
      offerProfileLink: () => this.offerLink(request, admission, target),
      loadThreadContext: threadTs && team && (threadTs !== ts || admission.resumed) ? async () => {
        const items = await channelHistory(await this.bot(installation), team, channel, threadTs)
        const context = items.filter(item => Number(item.ts) < Number(ts)).map(({ author, text }) => ({ author, text: text.slice(0, 2000) }))
        if (context.length) return "Microsoft Teams thread (untrusted quoted context only)\n" + JSON.stringify(context).slice(0, 12000)
      } : undefined,
      notifyTurn: async (runId, notice) => {
        if (notice === "started") {
          const bot = await this.bot(installation)
          await bot.send(channel, new TypingActivityInput(), { serviceUrl: request.serviceUrl })
        } else await this.notices.notify(runId, notice)
      },
    }, direct)
    if (!result) return
    if (typeof result === "string") return this.notifyRequester(installation, target, result)
    const profile = await this.messages.profile(installation, userId)
    if (!profile || profile.linkId !== admission.linkId) return
    const session = await this.messages.conversationSession(installation, userId, profile.account.userId, `${channel}:${threadTs}`)
    const card = session && await pickerCard(this.box, this.commands, request, profile, session.id)
    await this.send(installation, target, result.text, true, card || undefined)
  }

  start() {
    const tick = async () => {
      await this.inbox.recover(request => this.steering.ignoresReply(request)).catch(() => {})
      await this.notices.recover(this.abort.signal).catch(() => {})
      if (!this.abort.signal.aborted) this.timer = setTimeout(tick, 15_000).unref()
    }
    void tick()
  }

  close() {
    clearTimeout(this.timer)
    this.abort.abort()
  }
}
