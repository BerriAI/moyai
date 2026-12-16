import { DEFAULT_HARNESSES } from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import type { SenderProfile, WorkspaceMessages, WorkspaceSessions } from "../workspace/messages.js"
import type { SlackCommand, SlackRequest } from "./inbox.js"
import type { SlackThreadEvents } from "./thread.js"

export type SlackWorkspaceSessions = WorkspaceSessions
  & Partial<Pick<SessionOrchestrator, "switchHarness" | "listHarnesses">>

export const slackCommandHelp = [
  "Commands for this thread:",
  "• `@Moyai /model` — show this session’s agent and model",
  "• `@Moyai /model <model-id>` — use another model from the next turn",
  "• `@Moyai /agent` — show the agent and the ones available",
  "• `@Moyai /agent <agent> [model-id]` — switch the coding agent; the thread continues in a linked session",
  "• `@Moyai /allow @teammate` and `@Moyai /revoke @teammate` — change who can steer",
  "• `@Moyai /help` — show this list",
].join("\n")

const commandKeywords = new Set(["model", "agent", "harness", "help", "commands", "allow", "revoke"])
const modelIdMax = 512

/**
 * Parses a thread mention into a session command. Only the keywords above are
 * intercepted, so a slash prompt meant for the coding agent still becomes a
 * turn; a malformed known command replies with usage instead of starting one.
 */
export function parseSlackCommand(rawText: string, botUserId: string): SlackCommand | undefined {
  const mention = /^<@([A-Z0-9]+)>\s+(\S[\s\S]*)$/.exec(rawText.trim())
  if (!mention || mention[1] !== botUserId) return
  const [keyword, ...rest] = mention[2].trim().split(/\s+/)
  const slash = keyword.startsWith("/")
  const action = (slash ? keyword.slice(1) : keyword).toLowerCase()
  if (!commandKeywords.has(action)) return
  if (action === "allow" || action === "revoke") {
    const target = rest.length === 1 ? /^<@([A-Z0-9]+)>$/i.exec(rest[0]) : null
    if (target) return { action, target: target[1] }
    return slash ? { action: "help" } : undefined
  }
  if (!slash) return
  // Slack may wrap a pasted identifier in code formatting.
  const args = rest.map(arg => arg.replace(/^`+|`+$/g, ""))
  if (args.every(arg => arg && !/[<>]/.test(arg))) {
    if (action === "model" && args.length <= 1) return { action: "model", modelId: args[0] }
    if ((action === "agent" || action === "harness") && args.length <= 2) {
      return { action: "agent", harnessId: args[0], modelId: args[1] }
    }
  }
  return { action: "help" }
}

// Executes a session command for the thread owner. Ownership was already
// established by SlackSteering; the conversation binding scopes every change
// to the session this sender owns in this thread.
export class SlackSessionCommands {
  constructor(
    private readonly store: Store,
    private readonly messages: WorkspaceMessages,
    private readonly threads: SlackThreadEvents,
    private readonly sessions: SlackWorkspaceSessions,
    private readonly sessionLink: (sessionId: string) => string | undefined,
  ) {}

  private harnesses() {
    return this.sessions.listHarnesses?.() ?? DEFAULT_HARNESSES
  }

  private harnessName(id: string) {
    return this.harnesses().find(harness => harness.id === id)?.name ?? id
  }

  private available() {
    return this.harnesses().map(harness => `\`${harness.id}\``).join(", ")
  }

  async run(request: SlackRequest, sender: SenderProfile): Promise<string> {
    const { installation, channel, threadTs, command } = request
    if (!command || (command.action !== "model" && command.action !== "agent") || !threadTs) return slackCommandHelp
    const session = await this.messages.conversationSession(
      installation, sender.senderId, sender.account.userId, `${channel}:${threadTs}`,
    )
    if (!session) return "Start a session in this thread first."
    const current = `This session runs ${this.harnessName(session.harnessId)} with model \`${session.modelId}\`.`
    if (command.action === "model") {
      return command.modelId ? this.setModel(session.id, session.modelId, command.modelId) : current
    }
    if (!command.harnessId) return `${current} Available agents: ${this.available()}.`
    const wanted = command.harnessId.toLowerCase()
    const target = this.harnesses().find(harness =>
      harness.id.toLowerCase() === wanted || harness.slug.toLowerCase() === wanted || harness.name.toLowerCase() === wanted)
    if (!target) return `I don’t know the agent \`${command.harnessId}\`. Available agents: ${this.available()}.`
    if (target.id === session.harnessId) {
      if (command.modelId) return this.setModel(session.id, session.modelId, command.modelId)
      return `${current} Pick a different agent to switch: ${this.available()}.`
    }
    if (!this.sessions.switchHarness) return "Switching agents isn’t available here."
    let linked
    try {
      linked = await this.sessions.switchHarness({
        sessionId: session.id, harnessId: target.id, modelId: command.modelId, userId: session.userId,
      })
    } catch (error) {
      // 4xx reasons (busy, already switched) are written for the requester.
      const statusCode = error instanceof Error && "statusCode" in error ? error.statusCode : undefined
      if (error instanceof Error && typeof statusCode === "number" && statusCode < 500) return error.message
      throw error
    }
    const rebound = await this.messages.rebindConversation(
      installation, sender.senderId, session.userId, `${channel}:${threadTs}`, session.id, linked.id,
    )
    if (rebound) await this.threads.watch(installation, channel, threadTs, linked.id, sender.senderId)
    const suffix = rebound ? " This thread now continues there." : ` Follow it in Moyai; this thread stays on the previous session.`
    return `Switched to ${target.name} with model \`${linked.modelId}\` in a linked session${withLink(this.sessionLink(linked.id))}.${suffix}`
  }

  private async setModel(sessionId: string, currentModelId: string, modelId: string) {
    if (modelId.length > modelIdMax) return "That model id is too long."
    if (modelId === currentModelId) return `Already using \`${modelId}\`.`
    const updated = await this.store.updateSession(sessionId, { modelId })
    if (!updated) return "Start a session in this thread first."
    return `Switching to \`${modelId}\` from the next turn. If the model id is wrong, the turn will fail — send \`@Moyai /model\` to check.`
  }
}

function withLink(link: string | undefined) {
  return link ? ` ${link}` : ""
}
