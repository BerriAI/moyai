import { randomUUID } from "node:crypto"
import { MessageActivityInput, TypingActivityInput, type Activity } from "@microsoft/teams.api"
import type { Run, Session } from "@moyai/shared"
import type { AuthUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { WorkspaceTools } from "../runtime/lifecycle.js"
import { SessionCommands, type CommandSessions, type ModelCatalog } from "../workspace/commands.js"
import type { ReplyTarget } from "../workspace/delivery-reply.js"
import { WorkspaceInbox, type Admission, type WorkspaceRequest } from "../workspace/inbox.js"
import { assertWorkspaceEncryptionSecret, invalidProfileLink, SecretBox, WorkspaceAccessRevoked, WorkspaceError, WorkspaceMessages, type SenderLogin } from "../workspace/messages.js"
import { WorkspaceNotices } from "../workspace/notices.js"
import { SessionProfiles } from "../workspace/profiles.js"
import { WorkspaceSteering } from "../workspace/steering.js"
import { WorkspaceThreads } from "../workspace/threads.js"
import { teamsApp, teamsRequest, type TeamsSettings } from "./bot.js"

const settingsKey = "teams:workspace"
const linkPurpose = "teams:profile-link"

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
    const app = teamsApp(settings)
    app.use(async ({ activity }) => this.receive(settings, activity))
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

  private async receive(settings: TeamsSettings, activity: Activity) {
    const request = teamsRequest(settings, activity)
    if (!request || (await this.current())?.revision !== settings.revision) return
    const { installation, channel, ts, threadTs, userId, isChannelReply } = request
    if (activity.type !== "message") return this.inbox.cancel(installation, channel, ts)
    const linkId = await this.messages.profileId(installation, userId)
    if (isChannelReply && (!linkId || !threadTs || (!await this.inbox.starting(installation, channel, threadTs)
      && !await this.threads.active(installation, channel, threadTs)))) return
    await this.inbox.receive(request, linkId, isChannelReply && await this.steering.ignoresReply(request))
  }

  private async bot(installation: string) {
    const settings = await this.current()
    if (settings?.installation !== installation) throw new WorkspaceAccessRevoked()
    return this.client(settings)
  }

  private async members(installation: string, tenantId: string, channel: string, ...ids: string[]) {
    const app = await this.bot(installation)
    const members = await Promise.all(ids.map(id => app.api.conversations.members(channel).getById(id)))
    return members.every((member, index) => member.id === ids[index] && member.tenantId === tenantId
      && member.aadObjectId && member.userRole !== "guest" && member.userRole !== "anonymous")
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
    return { instructions: "Reply in the originating Microsoft Teams conversation. Use authorized Gateway connectors for other requests." }
  }

  private sessionLink(id: string) {
    return `[Open in Moyai](${new URL(`/sessions/${encodeURIComponent(id)}`, this.config.publicUrl)})`
  }

  private async send(installation: string, target: ReplyTarget, text: string, privateReply: boolean) {
    const bot = await this.bot(installation)
    const message = new MessageActivityInput(text).withTextFormat("markdown")
    if (target.threadTs && privateReply) message.withRecipient({ id: target.senderId, role: "user" }, true)
    const sent = target.threadTs ? await bot.reply(target.channel, target.threadTs, message) : await bot.send(target.channel, message)
    return sent.id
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
    await this.notifyRequester(installation, target, `[Link your Teams profile to Moyai](${url}) within five minutes. ` +
      (resume ? "I’ll pick up your latest request." : "Send your command again after linking."))
  }

  async confirmProfileLink(token: string, user?: AuthUser, allowTools = false) {
    const data = this.box.open<{ installation: string; userId: string; displayName?: string; nonce: string }>(linkPurpose, token)
    if (!data || (await this.current())?.installation !== data.installation) throw invalidProfileLink("Teams")
    const { installation, userId, nonce, displayName } = data
    const resuming = await this.messages.confirmProfileLink(installation, userId, nonce, user, allowTools,
      (tx, messageId, linkId) => this.inbox.resume(tx, installation, messageId, nonce, linkId))
    return { userId, displayName, workspace: "Microsoft Teams", resuming }
  }

  private async dispatch(request: WorkspaceRequest, admission: Admission) {
    const settings = await this.current()
    const { installation, channel, threadTs, ts, userId, direct, isChannelReply, message } = request
    if (settings?.installation !== installation) return
    const target = { channel, threadTs, senderId: userId }
    const result = await this.messages.handle(installation, {
      sender: { id: userId }, message, signal: this.abort.signal, followUpOnly: isChannelReply,
      source: { kind: "teams", channel, ts, senderId: userId, botUserId: `28:${settings.clientId}`,
        delivery: direct ? "dm" : "thread", ...(threadTs && { threadTs }), ...(isChannelReply && { intent: "reply" }) },
      conversation: { id: threadTs ? `${channel}:${threadTs}` : channel },
      profileLinkRefresh: admission.resumed ? "resumed" : admission.linkId === null && this.commands.canResume(request) ? "unlinked" : undefined,
      linkId: admission.linkId, admitted: admission.admitted,
      isCurrentInstallation: async () => (await this.current())?.installation === installation && await admission.current()
        && (!isChannelReply || !await this.steering.ignoresReply(request)),
      offerProfileLink: () => this.offerLink(request, admission, target),
      route: direct ? undefined : sender => this.steering.route(request, settings.tenantId, sender, admission.current),
      onSession: async (sessionId, ownerId) => {
        if (threadTs) await this.threads.watch(installation, channel, threadTs, sessionId, ownerId)
      },
      onQueued: async (tx, runId, cursor, senderId, linkId) => {
        if (!await admission.current(tx)) throw new WorkspaceAccessRevoked()
        await this.notices.watch(tx, runId, { installation, target: { ...target, senderId }, linkId, cursor, nativeReply: true })
      },
      notifyTurn: async (runId, notice) => {
        if (notice === "started") {
          const bot = await this.bot(installation)
          await bot.send(channel, new TypingActivityInput())
        } else await this.notices.notify(runId, notice)
      },
    }, direct)
    if (result) await this.notifyRequester(installation, target, typeof result === "string" ? result : result.text)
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
