import { DEFAULT_HARNESSES } from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import type { SenderProfile, WorkspaceMessages, WorkspaceSessions } from "../workspace/messages.js"
import type { Admission, SlackCommand, SlackRequest } from "./inbox.js"
import type { SlackThreadEvents } from "./thread.js"

export type SlackWorkspaceSessions = WorkspaceSessions
  & Partial<Pick<SessionOrchestrator, "switchHarness" | "listHarnesses">>
export type SlackModelCatalog = LiteLLMGateway["listModels"]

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

function chatSwitch(text: string) {
  const match = /^(?:please\s+)?(?:switch|change)(?:\s+(?:(?:my|the|this)\s+)?(model|agent|harness))?\s+to\s+([^\n]+?)[.!]?$/i.exec(text)
  if (!match) return
  const [, kind, selection] = match
  const [target, model, extra] = selection.split(/\s+with\s+(?:model\s+)?/i)
  const unquote = (value: string) => value.trim().replace(/^`([^`]+)`$/, "$1")
  if (extra !== undefined || (model !== undefined && !unquote(model))) return
  return { kind: kind?.toLowerCase(), target: unquote(target), model: model && unquote(model) }
}

type ChatSwitch = NonNullable<ReturnType<typeof chatSwitch>>

const claudeTier = /^(?:haiku|sonnet|opus|fable)$/
const modelPath = (id: string) => id.toLowerCase().split("/")

function claudeRelease(id: string, tier: string) {
  const name = modelPath(id).at(-1)!
  if (name === `claude-${tier}-latest` || name.endsWith(`.claude-${tier}-latest`)) return [0, 0, 0]
  const release = name.match(/(?:^|\.)claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-(\d{8}))?(?:-v\d+:\d+)?$/)
  if (release?.[1] === tier) return release.slice(2, 5).map(value => Number(value ?? 0))
  const legacy = name.match(/(?:^|\.)claude-(\d+)(?:-(\d{1,2}))?-([a-z]+)(?:-(\d{8}))?(?:-v\d+:\d+)?$/)
  if (legacy?.[3] === tier) return [legacy[1], legacy[2], legacy[4]].map(value => Number(value ?? 0))
}

function matchingModels(ids: string[], target: string, currentModel: string) {
  const name = target.toLowerCase()
  const currentPath = modelPath(currentModel)
  const provider = currentPath.length > 1 ? currentPath[0] : undefined
  const sameProvider = (id: string) => modelPath(id).length > 1 && modelPath(id)[0] === provider
  const tieBreak = (a: string, b: string) => Number(sameProvider(b)) - Number(sameProvider(a)) || a.localeCompare(b, "en")
  const exact = ids.filter(id => id.toLowerCase() === name)
  if (exact.length) return exact.includes(target) ? [target] : exact
  const byName = ids.filter(id => modelPath(id).at(-1) === name)
  if (byName.length) return [byName.sort(tieBreak)[0]]
  if (!/^[a-z0-9]+$/.test(name)) return []
  const matches = ids.filter(id => modelPath(id).at(-1)!.split(/[^a-z0-9]+/).includes(name))
  if (!claudeTier.test(name) || matches.length < 2) return matches
  const releases = matches.flatMap(id => {
    const version = claudeRelease(id, name)
    return version ? [{ id, version }] : []
  })
  if (releases.length !== matches.length) return matches
  releases.sort((a, b) => {
    const concrete = Number(b.version[0] > 0) - Number(a.version[0] > 0)
    const preferred = Number(sameProvider(b.id)) - Number(sameProvider(a.id))
    if (concrete || preferred) return concrete || preferred
    for (let index = 0; index < 3; index++) {
      const diff = b.version[index] - a.version[index]
      if (diff) return diff
    }
    return tieBreak(a.id, b.id)
  })
  return [releases[0].id]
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
    private readonly listModels?: SlackModelCatalog,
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

  private findHarness(wanted: string) {
    return this.harnesses().find(harness =>
      [harness.id, harness.slug, harness.name].some(name => name.toLowerCase() === wanted.toLowerCase()))
  }

  isChatCommand(text: string) {
    const chat = chatSwitch(text)
    return Boolean(chat && (chat.kind || chat.model !== undefined
      || this.findHarness(chat.target) || claudeTier.test(chat.target.toLowerCase())))
  }

  prepare(request: SlackRequest, sender: SenderProfile, isCurrent?: Admission["current"]) {
    const chat = !request.command ? chatSwitch(request.message.text) : undefined
    if (request.command || chat) return () => this.run(request, sender, chat, isCurrent)
  }

  private async run(
    request: SlackRequest, sender: SenderProfile, chat?: ChatSwitch, isCurrent?: Admission["current"],
  ): Promise<string | undefined> {
    const { installation, channel, threadTs } = request
    let { command } = request
    if (command && (command.action !== "model" && command.action !== "agent")) return slackCommandHelp
    if (!threadTs) return
    const session = await this.messages.conversationSession(
      installation, sender.senderId, sender.account.userId, `${channel}:${threadTs}`,
    )
    if (!session || session.teamId !== sender.account.teamId) {
      return command || (chat && this.isChatCommand(request.message.text)) ? "Start a session in this thread first." : undefined
    }
    if (chat) {
      const explicit = this.isChatCommand(request.message.text)
      const harness = chat.kind !== "model" && this.findHarness(chat.target)
      if (!harness && (chat.kind === "agent" || chat.kind === "harness")) {
        return `I don’t know the agent \`${chat.target}\`. Available agents: ${this.available()}.`
      }
      if (!harness && chat.model !== undefined) {
        return `I don’t know the agent \`${chat.target}\`. Available agents: ${this.available()}.`
      }
      const wanted = harness ? chat.model : chat.target
      let modelId: string | undefined
      if (wanted) {
        if (!explicit && /\s/.test(wanted)) return
        let models
        try {
          models = await this.listModels?.(sender.account.userId, sender.account.revision)
        } catch {
          return explicit ? "I couldn’t load your model catalog. Try again in a moment." : undefined
        }
        const matches = matchingModels([...new Set(models?.map(model => model.id))], wanted, session.modelId)
        if (matches.length > 1) return `Several models match \`${wanted}\`: ${matches.slice(0, 8).map(id => `\`${id}\``).join(", ")}. Use the exact model ID.`
        if (!matches.length) return explicit ? `I couldn’t find model \`${wanted}\` in your catalog.` : undefined
        modelId = matches[0]
      }
      if (await isCurrent?.() === false ||
        (await this.messages.profile(installation, sender.senderId))?.linkId !== sender.linkId) return
      command = harness ? { action: "agent", harnessId: harness.id, modelId } : { action: "model", modelId }
    }
    if (!command) return
    const current = `This session runs ${this.harnessName(session.harnessId)} with model \`${session.modelId}\`.`
    if (command.action === "model") {
      return command.modelId ? this.setModel(session.id, session.modelId, command.modelId) : current
    }
    if (!command.harnessId) return `${current} Available agents: ${this.available()}.`
    const target = this.findHarness(command.harnessId)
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
