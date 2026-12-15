import { randomUUID } from "node:crypto"
import { WebClient } from "@slack/web-api"
import { slackBotScopes, type SlackStatus } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { GatewayLogin } from "../gateway/login.js"
import { assertWorkspaceEncryptionSecret, SecretBox, WorkspaceError, WorkspaceMessages, type PendingReply, type WorkspaceContext, type WorkspaceSessions } from "../workspace/messages.js"
import { SlackPersonaStore } from "./personas.js"

const settingsKey = "slack:workspace"
type Credentials = { botToken: string; appToken: string }
interface Settings extends Credentials {
  installation: string
  workspaceId: string
  botUserId: string
  revision: string
  workspace: string
  bot: string
}

async function testSlack({ botToken, appToken }: Credentials) {
  const options = { timeout: 10_000, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true }
  const client = new WebClient(botToken, options)
  const bot = await client.auth.test().catch(() => null)
  if (!bot?.bot_id || !bot.team_id || !bot.user_id) throw new WorkspaceError("Could not verify the Slack bot token. Check the installation under OAuth & Permissions.")
  const missing = slackBotScopes.filter(scope => !bot.response_metadata?.scopes?.includes(scope))
  if (missing.length) throw new WorkspaceError(`Add ${missing.join(", ")} and reinstall the Slack app.`)
  const socket = await new WebClient(appToken, options).apps.connections.open({}).catch(() => null)
  if (!socket?.url) throw new WorkspaceError("Could not open Socket Mode. Check the app-level token and its connections:write scope.")
  const socketAppId = (() => {
    try { return new URL(socket.url).searchParams.get("app_id") } catch { return null }
  })() ?? appToken.split("-")[2] ?? null
  const botAppId = bot.app_id ?? (await client.bots.info({ bot: bot.bot_id }).catch(() => null))?.bot?.app_id ?? null
  if (!botAppId || !socketAppId || botAppId !== socketAppId) {
    throw new WorkspaceError("The bot token and app-level token must belong to the same Slack app.")
  }
  return { workspaceId: bot.team_id, workspace: bot.team || bot.team_id, botUserId: bot.user_id, bot: bot.user || bot.user_id }
}

async function deliverSlackReply(settings: Settings, target: PendingReply, text: string) {
  await new WebClient(settings.botToken, { timeout: 10_000 }).chat.postMessage({
    channel: target.channel,
    ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
    text,
  })
}

type Handler = (context: WorkspaceContext) => Promise<string | undefined>
interface Chat {
  onMessage(handler: Handler): void
  run(): Promise<void>
  close(): Promise<void>
}

async function createChat(settings: Settings): Promise<Chat> {
  // Only the server image ships the native SDK. Keep other server entry points portable.
  const sdk = "@berriai/agentchat"
  try {
    const { AgentChat, Slack } = await import(sdk)
    const { botToken, appToken, workspaceId, botUserId } = settings
    return new AgentChat({ channels: [new Slack({ botToken, appToken, workspaceId, botUserId, ackEmoji: null })] })
  } catch {
    throw new WorkspaceError("This server needs the AgentChat native SDK. Use the Moyai server image.", 503)
  }
}

interface Runtime { revision: string; chat: Chat; abort: AbortController; failed: boolean }

export class SlackWorkspace {
  readonly messages: WorkspaceMessages
  readonly personas: SlackPersonaStore
  private readonly box: SecretBox
  private readonly sessionSecret: string
  private active?: Runtime
  private pending = Promise.resolve()
  private timer?: NodeJS.Timeout

  constructor(
    private readonly store: Store,
    config: Pick<AppConfig, "sessionSecret" | "publicUrl" | "defaultModel">,
    private readonly sessions: WorkspaceSessions,
    login?: GatewayLogin,
    private readonly verify = testSlack,
    private readonly create = createChat,
    private readonly deliver = deliverSlackReply,
  ) {
    this.sessionSecret = config.sessionSecret
    this.box = new SecretBox(config.sessionSecret)
    this.messages = new WorkspaceMessages({ id: "slack", name: "Slack" }, store, config, sessions, login)
    this.personas = new SlackPersonaStore(store)
  }

  private decode(raw: string | null) {
    const settings = this.box.open<Settings>(settingsKey, raw)
    if (raw && !settings) throw new WorkspaceError("Could not decrypt Slack settings. Check MOYAI_SESSION_SECRET.", 503)
    return settings
  }

  async current() {
    return this.decode(await this.store.getGatewayGrant(settingsKey))
  }

  async status(): Promise<SlackStatus> {
    const settings = await this.current()
    if (!settings) return { revision: null, state: "disconnected" }
    if (this.active?.revision !== settings.revision) {
      await this.sync().catch(() => {})
    }
    const { revision, workspace, bot } = settings
    if (this.active?.revision !== revision || this.active.failed) {
      return { revision, workspace, bot, state: "error", error: "Slack delivery stopped. Check the credentials and reconnect." }
    }
    return { revision, workspace, bot, state: "running" }
  }

  async change(revision: string | null, credentials: Credentials | null) {
    if (credentials) assertWorkspaceEncryptionSecret(this.sessionSecret)
    const identity = credentials && await this.verify(credentials)
    let prepared: Runtime | undefined
    try {
      await this.store.updateGatewayGrant(settingsKey, async raw => {
        const previous = this.decode(raw)
        if ((previous?.revision ?? null) !== revision) throw new WorkspaceError("Slack settings changed. Refresh and try again.", 409)
        if (!credentials || !identity) return null
        if (previous && (previous.workspaceId !== identity.workspaceId || previous.botUserId !== identity.botUserId)) {
          throw new WorkspaceError("Disconnect the current Slack bot before connecting a different one.", 409)
        }
        const settings = { ...credentials, ...identity, installation: previous?.installation ?? randomUUID(), revision: randomUUID() }
        // Fail before replacing a working configuration if the native SDK cannot load.
        prepared = await this.prepare(settings)
        return this.box.seal(settingsKey, settings)
      })
      await this.sync(prepared)
    } finally {
      if (prepared && this.active !== prepared) await prepared.chat.close()
    }
    return this.status()
  }

  start() {
    const refresh = () => void this.sync().catch(() => console.error("Could not load the Slack workspace integration."))
    refresh()
    // Pick up credential edits from other replicas. AgentChat owns socket reconnects.
    this.timer = setInterval(refresh, 15_000)
    this.timer.unref()
  }

  private async prepare(settings: Settings): Promise<Runtime> {
    const chat = await this.create(settings)
    const active = { revision: settings.revision, chat, abort: new AbortController(), failed: false }
    chat.onMessage(async context => {
      const { team_id, channel_type } = context.message.metadata
      if (team_id !== settings.workspaceId || (await this.current())?.revision !== active.revision) return
      const text = typeof context.message.text === "string" ? context.message.text : ""
      const channel = typeof context.message.metadata.channel === "string"
        ? context.message.metadata.channel
        : context.conversation.id
      const threadTs = typeof context.message.metadata.thread_ts === "string"
        ? context.message.metadata.thread_ts
        : undefined
      // DMs always go through linked-account authorization in WorkspaceMessages.handle.
      if (channel_type !== "im") {
        const decision = await this.personas.route({
          channel,
          threadTs,
          isDm: false,
          text,
        })
        if (decision.targets.length > 0) {
          for (const target of decision.targets) {
            const session = await this.store.getSession(target.persona.sessionId)
            if (!session) continue
            const hint = target.reason === "multi_bot_hint"
              ? ` (Multiple bots listen here: ${[target.persona.name, ...target.otherPersonas].join(", ")}. If this asks for work, post one short line naming the bots; otherwise stay silent.)`
              : ""
            const prompt = `[slack:${channel}${threadTs ? `:${threadTs}` : ""}] (${target.reason}${hint})\n${text}`
            const afterSeq = session.latestEventSeq
            const started = await this.sessions.startTurn({
              sessionId: session.id,
              prompt,
              userId: session.userId,
              teamId: session.teamId,
              interactive: false,
              operationKey: `slack-persona-${target.persona.sessionId}-${context.message.id}`,
            }).catch(() => null)
            if (started) {
              const runId = started.run.id
              const messageTs = typeof context.message.metadata.ts === "string" ? context.message.metadata.ts : undefined
              const replyThreadTs = threadTs ?? messageTs
              let done = false
              let stopWatch = () => {}
              const cleanup = () => {
                if (done) return
                done = true
                clearTimeout(timeout)
                clearTimeout(hardCap)
                stopWatch()
              }
              const timeout = setTimeout(() => {
                void this.store.getRun(runId).then((r) => {
                  if (!r || r.finishedAt) cleanup()
                }).catch(cleanup)
              }, 15 * 60_000)
              timeout.unref()
              const hardCap = setTimeout(cleanup, 2 * 60 * 60_000)
              hardCap.unref()
              stopWatch = this.sessions.watchEvents(
                session.id,
                afterSeq,
                (ev) => {
                  if (ev.runId !== runId) return
                  if (ev.kind === "assistant_message" && typeof ev.payload.text === "string" && ev.payload.text.trim()) {
                    cleanup()
                    const client = new WebClient(settings.botToken, { timeout: 10_000 })
                    const postReply = async () => {
                      try {
                        return await client.chat.postMessage({
                          channel,
                          ...(replyThreadTs ? { thread_ts: replyThreadTs } : {}),
                          username: target.persona.name,
                          text: ev.payload.text as string,
                        })
                      } catch {
                        // Fall back without `username` if the app lacks `chat:write.customize`.
                        return await client.chat.postMessage({
                          channel,
                          ...(replyThreadTs ? { thread_ts: replyThreadTs } : {}),
                          text: `*${target.persona.name}*: ${ev.payload.text as string}`,
                        })
                      }
                    }
                    void postReply().then((posted) => {
                      const claimedThread = replyThreadTs ?? (typeof posted.ts === "string" ? posted.ts : undefined)
                      if (claimedThread) void this.personas.recordThreadOwnership(session.id, `${channel}:${claimedThread}`)
                    }).catch(() => {})
                  } else if (ev.kind === "error" || (ev.kind === "status" && (ev.payload.status === "idle" || ev.payload.status === "failed" || ev.payload.status === "interrupted"))) {
                    cleanup()
                  }
                },
                cleanup,
              )
            }
          }
          return
        }
      }
      const response = await this.messages.handle(settings.installation, context, channel_type === "im")
      if (this.active === active && (await this.current())?.revision === active.revision) return response
    })
    return active
  }

  private sync(prepared?: Runtime) {
    const next = this.pending.then(async () => {
      const settings = await this.current()
      if (settings?.revision === this.active?.revision) {
        if (settings && this.active) {
          void this.messages.resumePending(
            settings.installation,
            (target, text) => this.deliver(settings, target, text),
            this.active.abort.signal,
          ).catch(() => {})
        }
        return
      }
      await this.stop()
      if (!settings) return
      const active = prepared?.revision === settings.revision ? prepared : await this.prepare(settings)
      this.active = active
      const stopped = () => { active.failed = true }
      void active.chat.run().then(stopped, stopped)
      void this.messages.resumePending(
        settings.installation,
        (target, text) => this.deliver(settings, target, text),
        active.abort.signal,
      ).catch(() => {})
    })
    this.pending = next.catch(() => {})
    return next
  }

  private async stop() {
    const previous = this.active
    this.active = undefined
    previous?.abort.abort()
    await previous?.chat.close()
  }

  async close() {
    clearInterval(this.timer)
    await this.pending
    await this.stop()
  }
}
