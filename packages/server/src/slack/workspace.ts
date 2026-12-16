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
  const tokenAppId = (() => {
    const part = appToken.split("-")[2]
    return part && /^A[A-Z0-9]+$/i.test(part) ? part.toUpperCase() : null
  })()
  const socketUrlAppId = (() => {
    try {
      const val = new URL(socket.url).searchParams.get("app_id")
      return val && /^A[A-Z0-9]+$/i.test(val) ? val.toUpperCase() : null
    } catch {
      return null
    }
  })()
  const socketAppId = tokenAppId ?? socketUrlAppId
  const rawBotAppId = bot.app_id ?? (await client.bots.info({ bot: bot.bot_id }).catch(() => null))?.bot?.app_id ?? null
  const botAppId = typeof rawBotAppId === "string" && rawBotAppId ? rawBotAppId.toUpperCase() : null
  if (botAppId && socketAppId && botAppId !== socketAppId) {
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
  const appClient = new WebClient(settings.appToken, { timeout: 10_000 })
  const botClient = new WebClient(settings.botToken, { timeout: 10_000 })
  let handler: Handler | undefined
  let closed = false
  let currentWs: WebSocket | undefined
  const abort = new AbortController()
  const seen = new Set<string>()
  const remember = (key: string): boolean => {
    if (seen.has(key)) return false
    seen.add(key)
    if (seen.size > 1000) {
      const oldest = seen.values().next().value
      if (oldest) seen.delete(oldest)
    }
    return true
  }

  return {
    onMessage(fn: Handler) {
      handler = fn
    },
    async run() {
      let backoffMs = 1000
      while (!closed) {
        try {
          const opened = await appClient.apps.connections.open({})
          const url = typeof opened.url === "string" ? opened.url : null
          if (!url) throw new Error("Slack apps.connections.open returned no WebSocket URL")
          await new Promise<void>((resolve, reject) => {
            if (closed) return resolve()
            const ws = new WebSocket(url)
            currentWs = ws
            let settled = false
            const done = (err?: Error) => {
              if (settled) return
              settled = true
              if (currentWs === ws) currentWs = undefined
              if (err) reject(err)
              else resolve()
            }
            ws.addEventListener("open", () => {
              backoffMs = 1000
              console.log(`[slack-socket] connected (workspace=${settings.workspace}, bot=${settings.bot})`)
            })
            ws.addEventListener("message", (evt) => {
              let frame: Record<string, unknown>
              try {
                frame = JSON.parse(typeof evt.data === "string" ? evt.data : String(evt.data)) as Record<string, unknown>
              } catch {
                return
              }
              if (typeof frame.envelope_id === "string" && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ envelope_id: frame.envelope_id }))
              }
              if (frame.type === "disconnect") {
                ws.close()
                return
              }
              if (frame.type !== "events_api" || !handler) return
              const payload = frame.payload as Record<string, unknown> | undefined
              const event = payload?.event as Record<string, unknown> | undefined
              if (!event) return
              const eventType = typeof event.type === "string" ? event.type : ""
              if (eventType !== "message" && eventType !== "app_mention") return
              const subtype = typeof event.subtype === "string" ? event.subtype : undefined
              if (subtype && subtype !== "file_share") return
              if (event.bot_id || event.user === settings.botUserId) return
              const channel = typeof event.channel === "string" ? event.channel : ""
              const ts = typeof event.ts === "string" ? event.ts : ""
              const user = typeof event.user === "string" ? event.user : ""
              if (!channel || !ts || !user) return
              if (!remember(`${channel}:${ts}`)) return
              const threadTs = typeof event.thread_ts === "string" ? event.thread_ts : undefined
              const text = typeof event.text === "string" ? event.text : ""
              const channelType = typeof event.channel_type === "string"
                ? event.channel_type
                : (channel.startsWith("D") ? "im" : channel.startsWith("G") ? "group" : "channel")
              const teamId = typeof payload?.team_id === "string" ? payload.team_id : settings.workspaceId
              const addressed = eventType === "app_mention" || channelType === "im" || text.includes(`<@${settings.botUserId}>`)
              const replyThreadTs = threadTs ?? (channelType === "im" ? undefined : ts)
              const context: WorkspaceContext = {
                sender: { id: user },
                conversation: { id: threadTs ? `${channel}:${threadTs}` : channel },
                message: {
                  id: `${channel}:${ts}`,
                  text,
                  metadata: {
                    team_id: teamId,
                    channel,
                    channel_id: channel,
                    channel_type: channelType,
                    ts,
                    ...(threadTs ? { thread_ts: threadTs } : {}),
                    user,
                    ...(Array.isArray(event.files) ? { files: event.files } : {}),
                    addressed,
                  },
                },
                signal: abort.signal,
                async reply(replyText: string) {
                  return botClient.chat.postMessage({
                    channel,
                    ...(replyThreadTs ? { thread_ts: replyThreadTs } : {}),
                    text: replyText,
                  })
                },
              }
              void handler(context).then(async (replyText) => {
                if (typeof replyText === "string" && replyText.trim()) {
                  await context.reply(replyText)
                }
              }).catch((err) => {
                console.error("[slack-socket] handler error:", err instanceof Error ? err.message : String(err))
              })
            })
            ws.addEventListener("close", () => done())
            ws.addEventListener("error", () => done(new Error("Slack Socket Mode WebSocket error")))
          })
        } catch (err) {
          if (closed) break
          console.error("[slack-socket] connection error:", err instanceof Error ? err.message : String(err))
        }
        if (closed) break
        await new Promise((r) => setTimeout(r, backoffMs))
        backoffMs = Math.min(backoffMs * 2, 10_000)
      }
    },
    async close() {
      closed = true
      abort.abort()
      currentWs?.close()
    },
  }
}

interface Runtime { revision: string; chat: Chat; abort: AbortController; failed: boolean }

export interface SlackFileSummary {
  id: string
  name: string
  mimetype: string
  size: number
}

export interface SlackHistoryEntry {
  ts: string
  user: string
  userName: string
  text: string
  threadTs?: string
  files: SlackFileSummary[]
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function extractFiles(raw: unknown): SlackFileSummary[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object" && typeof (f as Record<string, unknown>).id === "string"))
    .map((f) => ({
      id: String(f.id),
      name: typeof f.name === "string" ? f.name : String(f.id),
      mimetype: typeof f.mimetype === "string" ? f.mimetype : "application/octet-stream",
      size: typeof f.size === "number" ? f.size : 0,
    }))
}

export class SlackWorkspace {
  readonly messages: WorkspaceMessages
  readonly personas: SlackPersonaStore
  private readonly box: SecretBox
  private readonly sessionSecret: string
  private readonly userNameCache = new Map<string, string>()
  private readonly channelNameCache = new Map<string, string>()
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

  private async requireClient(): Promise<{ settings: Settings; client: WebClient }> {
    const settings = await this.current()
    if (!settings) throw new WorkspaceError("Connect a Slack workspace first.", 503)
    return { settings, client: new WebClient(settings.botToken, { timeout: 10_000 }) }
  }

  private async lookupUserName(client: WebClient, userId?: string): Promise<string> {
    if (!userId) return "unknown"
    const cached = this.userNameCache.get(userId)
    if (cached) return cached
    const info = await client.users.info({ user: userId }).catch(() => null)
    const name = info?.user?.profile?.display_name || info?.user?.real_name || info?.user?.name || userId
    this.userNameCache.set(userId, name)
    return name
  }

  private async lookupChannelName(client: WebClient, channelId: string): Promise<string | undefined> {
    const cached = this.channelNameCache.get(channelId)
    if (cached) return cached
    const info = await client.conversations.info({ channel: channelId }).catch(() => null)
    const name = info?.channel?.name
    if (name) this.channelNameCache.set(channelId, name)
    return name
  }

  async resolveChannelTarget(raw: string): Promise<{ id: string; name?: string }> {
    const cleaned = raw.trim().replace(/^#/, "")
    if (!cleaned) throw new WorkspaceError("Channel name or ID is required.", 400)
    const { client } = await this.requireClient()
    if (/^[CGD][A-Z0-9]{8,}$/i.test(cleaned)) {
      const id = cleaned.toUpperCase()
      if (id.startsWith("C")) {
        await client.conversations.join({ channel: id }).catch(() => {})
      }
      const name = await this.lookupChannelName(client, id)
      return { id, name }
    }
    let cursor: string | undefined
    for (let page = 0; page < 10; page++) {
      const res = await client.conversations.list({
        types: "public_channel,private_channel",
        exclude_archived: true,
        limit: 200,
        ...(cursor ? { cursor } : {}),
      }).catch(() => null)
      const channels = res?.channels ?? []
      const match = channels.find((c) => typeof c.name === "string" && c.name.toLowerCase() === cleaned.toLowerCase() && typeof c.id === "string")
      if (match?.id) {
        if (!match.is_member && !match.is_private) {
          await client.conversations.join({ channel: match.id }).catch(() => {})
        }
        if (match.name) this.channelNameCache.set(match.id, match.name)
        return { id: match.id, name: match.name }
      }
      cursor = res?.response_metadata?.next_cursor || undefined
      if (!cursor) break
    }
    throw new WorkspaceError(`Slack channel '${raw}' not found. Invite the Slack app to private channels first.`, 404)
  }

  async postAsPersona(
    sessionId: string,
    input: { channel: string; threadTs?: string; text: string },
  ): Promise<{ channel: string; ts?: string; persona: string | null }> {
    const { client } = await this.requireClient()
    const persona = await this.personas.getBySession(sessionId)
    const resolved = /^[CGD][A-Z0-9]{8,}$/i.test(input.channel.trim())
      ? { id: input.channel.trim().toUpperCase() }
      : await this.resolveChannelTarget(input.channel)
    let posted
    if (persona) {
      try {
        posted = await client.chat.postMessage({
          channel: resolved.id,
          ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
          username: persona.name,
          text: input.text,
        })
      } catch {
        posted = await client.chat.postMessage({
          channel: resolved.id,
          ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
          text: `*${persona.name}*: ${input.text}`,
        })
      }
    } else {
      posted = await client.chat.postMessage({
        channel: resolved.id,
        ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
        text: input.text,
      })
    }
    const ts = typeof posted.ts === "string" ? posted.ts : undefined
    const claimedThread = input.threadTs ?? ts
    if (persona && claimedThread) {
      await this.personas.recordThreadOwnership(sessionId, `${resolved.id}:${claimedThread}`)
    }
    return { channel: resolved.id, ts, persona: persona?.name ?? null }
  }

  async getHistory(input: { channel: string; threadTs?: string; limit?: number }): Promise<SlackHistoryEntry[]> {
    const { client } = await this.requireClient()
    const resolved = /^[CGD][A-Z0-9]{8,}$/i.test(input.channel.trim())
      ? { id: input.channel.trim().toUpperCase() }
      : await this.resolveChannelTarget(input.channel)
    const limit = Math.min(Math.max(input.limit ?? 30, 1), 100)
    const res = input.threadTs
      ? await client.conversations.replies({ channel: resolved.id, ts: input.threadTs, limit })
      : await client.conversations.history({ channel: resolved.id, limit })
    const rawMessages = (res.messages ?? []) as Array<Record<string, unknown>>
    const sorted = [...rawMessages].sort((a, b) => String(a.ts ?? "").localeCompare(String(b.ts ?? "")))
    const entries: SlackHistoryEntry[] = []
    for (const msg of sorted) {
      const userId = typeof msg.user === "string" ? msg.user : (typeof msg.username === "string" ? msg.username : "bot")
      const userName = typeof msg.user === "string" ? await this.lookupUserName(client, msg.user) : userId
      entries.push({
        ts: String(msg.ts ?? ""),
        user: userId,
        userName,
        text: typeof msg.text === "string" ? msg.text : "",
        ...(typeof msg.thread_ts === "string" ? { threadTs: msg.thread_ts } : {}),
        files: extractFiles(msg.files),
      })
    }
    return entries
  }

  async downloadFile(
    fileId: string,
    maxBytes = 10 * 1024 * 1024,
  ): Promise<{ id: string; name: string; mimetype: string; size: number; data: Buffer }> {
    const { settings, client } = await this.requireClient()
    const info = await client.files.info({ file: fileId }).catch(() => null)
    const file = info?.file as Record<string, unknown> | undefined
    if (!file) throw new WorkspaceError(`Slack file '${fileId}' not found (ensure the Slack app has the files:read scope).`, 404)
    const size = typeof file.size === "number" ? file.size : 0
    if (size > maxBytes) {
      throw new WorkspaceError(`Slack file '${fileId}' (${formatFileSize(size)}) exceeds the ${formatFileSize(maxBytes)} limit.`, 413)
    }
    const sharedChannels = [
      ...(Array.isArray(file.channels) ? file.channels.map(String) : []),
      ...(Array.isArray(file.groups) ? file.groups.map(String) : []),
      ...(Array.isArray(file.ims) ? file.ims.map(String) : []),
    ]
    const hasIm = Array.isArray(file.ims) && file.ims.length > 0
    const allowed = await this.personas.isFileAccessible(sharedChannels, hasIm)
    if (!allowed) {
      throw new WorkspaceError("This file was not shared in a channel, thread, or DM that any active bot listens to.", 403)
    }
    const downloadUrl = typeof file.url_private_download === "string"
      ? file.url_private_download
      : typeof file.url_private === "string"
        ? file.url_private
        : null
    if (!downloadUrl) throw new WorkspaceError("Slack file has no downloadable URL.", 404)
    const parsedUrl = new URL(downloadUrl)
    if (parsedUrl.protocol !== "https:" || (!parsedUrl.hostname.endsWith(".slack.com") && parsedUrl.hostname !== "slack.com")) {
      throw new WorkspaceError("Unexpected Slack file host.", 400)
    }
    const res = await fetch(downloadUrl, {
      headers: { authorization: `Bearer ${settings.botToken}` },
      redirect: "follow",
    })
    if (!res.ok) throw new WorkspaceError(`Could not download Slack file (HTTP ${res.status}).`, 502)
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > maxBytes) {
      throw new WorkspaceError(`Downloaded file exceeds the ${formatFileSize(maxBytes)} limit.`, 413)
    }
    return {
      id: fileId,
      name: typeof file.name === "string" ? file.name : `${fileId}.bin`,
      mimetype: typeof file.mimetype === "string" ? file.mimetype : "application/octet-stream",
      size: buf.length,
      data: buf,
    }
  }

  private async prepare(settings: Settings): Promise<Runtime> {
    const chat = await this.create(settings)
    const active = { revision: settings.revision, chat, abort: new AbortController(), failed: false }
    chat.onMessage(async context => {
      const { team_id, channel_type } = context.message.metadata
      if (team_id !== settings.workspaceId || (await this.current())?.revision !== active.revision) return
      // Ignore messages from bots/apps so personas cannot answer each other in a loop.
      if (context.message.metadata.bot_id || context.message.metadata.subtype === "bot_message") return
      const text = typeof context.message.text === "string" ? context.message.text : ""
      const channel = typeof context.message.metadata.channel === "string"
        ? context.message.metadata.channel
        : context.conversation.id
      const messageTs = typeof context.message.metadata.ts === "string" ? context.message.metadata.ts : undefined
      const threadTs = typeof context.message.metadata.thread_ts === "string"
        ? context.message.metadata.thread_ts
        : undefined
      const replyThreadTs = threadTs ?? messageTs
      const isDm = channel_type === "im"
      const client = new WebClient(settings.botToken, { timeout: 10_000 })
      const channelName = isDm ? undefined : await this.lookupChannelName(client, channel)
      const decision = await this.personas.route({
        channel,
        channelName,
        threadTs,
        isDm,
        text,
      })
      if (decision.targets.length > 0) {
        const authorId = typeof context.message.metadata.user === "string"
          ? context.message.metadata.user
          : "unknown"
        const authorName = authorId !== "unknown" ? await this.lookupUserName(client, authorId) : "unknown"
        const files = extractFiles(context.message.metadata.files)
        const filesLine = files.length > 0
          ? `\nFiles: ${files.map((f) => `${f.id} ${f.name} (${f.mimetype}, ${formatFileSize(f.size)})`).join(", ")}`
          : ""
        for (const target of decision.targets) {
          const session = await this.store.getSession(target.persona.sessionId)
          if (!session) continue
          const situation = target.reason === "named"
            ? `You (${target.persona.name}) were named in this message. Answer with \`moyai slack say ${channel}${replyThreadTs ? ` --thread ${replyThreadTs}` : ""} "..."\`.`
            : target.reason === "thread_owner"
              ? `This is a reply in a thread you own/watch. Answer with \`moyai slack say ${channel}${replyThreadTs ? ` --thread ${replyThreadTs}` : ""} "..."\`.`
              : target.reason === "sole_listener"
                ? `You (${target.persona.name}) are the only Moyai bot listening here. If this asks for work or an answer, reply with \`moyai slack say ${channel}${replyThreadTs ? ` --thread ${replyThreadTs}` : ""} "..."\`; on ordinary conversation between people, end your turn silently without calling \`moyai slack say\`.`
                : `Multiple bots listen here (${[target.persona.name, ...target.otherPersonas].join(", ")}) and nobody was named. If this asks for work, post one short line naming the bots with \`moyai slack say ${channel}${replyThreadTs ? ` --thread ${replyThreadTs}` : ""} "..."\`; otherwise end your turn silently.`
          const prompt = [
            "[moyai slack]",
            `Channel: ${isDm ? `DM (${channel})` : `#${channelName ?? channel} (${channel})`}`,
            ...(replyThreadTs ? [`Thread: ${replyThreadTs}`] : []),
            `From: ${authorName} (${authorId})`,
            `Situation: ${situation}${filesLine}`,
            "",
            text,
          ].join("\n")
          await this.sessions.startTurn({
            sessionId: session.id,
            prompt,
            userId: session.userId,
            teamId: session.teamId,
            interactive: false,
            operationKey: `slack-persona-${target.persona.sessionId}-${context.message.id}`,
          }).catch(() => null)
        }
        return
      }
      if (context.message.metadata.addressed === false) return
      const response = await this.messages.handle(settings.installation, context, isDm)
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
