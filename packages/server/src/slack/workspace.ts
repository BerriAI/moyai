import { randomUUID } from "node:crypto"
import { WebClient } from "@slack/web-api"
import { slackBotScopes, type SlackStatus } from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { GatewayLogin } from "../gateway/login.js"
import type { SlackContext, SlackIdentity, SlackMessages } from "./messages.js"

const settingsKey = "slack:workspace"
type Credentials = { botToken: string; appToken: string }
interface Settings extends Credentials, SlackIdentity {
  revision: string
  workspace: string
  bot: string
}

export class SlackError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message) }
}

async function testSlack({ botToken, appToken }: Credentials) {
  const options = { timeout: 10_000, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true }
  const bot = await new WebClient(botToken, options).auth.test().catch(() => null)
  if (!bot?.bot_id || !bot.team_id || !bot.user_id) throw new SlackError("Could not verify the Slack bot token. Check the installation under OAuth & Permissions.")
  const missing = slackBotScopes.filter(scope => !bot.response_metadata?.scopes?.includes(scope))
  if (missing.length) throw new SlackError(`Add ${missing.join(", ")} and reinstall the Slack app.`)
  const socket = await new WebClient(appToken, options).apps.connections.open({}).catch(() => null)
  if (!socket?.url) throw new SlackError("Could not open Socket Mode. Check the app-level token and its connections:write scope.")
  return { workspaceId: bot.team_id, workspace: bot.team || bot.team_id, botUserId: bot.user_id, bot: bot.user || bot.user_id }
}

type Handler = (context: SlackContext) => Promise<string | undefined>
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
    throw new SlackError("This server needs the AgentChat native SDK. Use the Moyai server image.", 503)
  }
}

interface Runtime { revision: string; chat: Chat; failed: boolean }

export class SlackWorkspace {
  private active?: Runtime
  private pending = Promise.resolve()
  private timer?: NodeJS.Timeout

  constructor(
    private readonly store: Store,
    private readonly login: GatewayLogin,
    readonly messages: SlackMessages,
    private readonly verify = testSlack,
    private readonly create = createChat,
  ) {}

  private decode(raw: string | null) {
    const settings = this.login.open<Settings>(settingsKey, raw)
    if (raw && !settings) throw new SlackError("Could not decrypt Slack settings. Check the deployment secret and Gateway configuration.", 503)
    return settings
  }

  async current() {
    return this.decode(await this.store.getGatewayGrant(settingsKey))
  }

  async status(): Promise<SlackStatus> {
    const settings = await this.current()
    if (!settings) return { revision: null, state: "disconnected" }
    const { revision, workspace, bot } = settings
    if (this.active?.revision !== revision || this.active.failed) {
      return { revision, workspace, bot, state: "error", error: "Slack delivery stopped. Check the credentials and reconnect." }
    }
    return { revision, workspace, bot, state: "running" }
  }

  async change(revision: string | null, credentials: Credentials | null) {
    const identity = credentials && await this.verify(credentials)
    let prepared: Runtime | undefined
    try {
      await this.store.updateGatewayGrant(settingsKey, async raw => {
        const previous = this.decode(raw)
        if ((previous?.revision ?? null) !== revision) throw new SlackError("Slack settings changed. Refresh and try again.", 409)
        if (!credentials || !identity) return null
        if (previous && (previous.workspaceId !== identity.workspaceId || previous.botUserId !== identity.botUserId)) {
          throw new SlackError("Disconnect the current Slack bot before connecting a different one.", 409)
        }
        const settings = { ...credentials, ...identity, installation: previous?.installation ?? randomUUID(), revision: randomUUID() }
        // Fail before replacing a working configuration if the native SDK cannot load.
        prepared = await this.prepare(settings)
        return this.login.seal(settingsKey, settings)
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
    const active = { revision: settings.revision, chat, failed: false }
    chat.onMessage(async context => {
      if ((await this.current())?.revision !== active.revision) return
      const response = await this.messages.handle(settings, context)
      if (this.active === active && (await this.current())?.revision === active.revision) return response
    })
    return active
  }

  private sync(prepared?: Runtime) {
    const next = this.pending.then(async () => {
      const settings = await this.current()
      if (settings?.revision === this.active?.revision) return
      await this.stop()
      if (!settings) return
      const active = prepared?.revision === settings.revision ? prepared : await this.prepare(settings)
      this.active = active
      const stopped = () => { active.failed = true }
      void active.chat.run().then(stopped, stopped)
    })
    this.pending = next.catch(() => {})
    return next
  }

  private async stop() {
    const previous = this.active
    this.active = undefined
    await previous?.chat.close()
  }

  async close() {
    clearInterval(this.timer)
    await this.pending
    await this.stop()
  }
}
