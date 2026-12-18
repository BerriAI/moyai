import { DEFAULT_HARNESSES, FEEDBACK_EXPECTATIONS_MAX, SLACK_COMMAND_KEYWORDS, stripFeedbackQuotes } from "@moyai/shared"
import type { HarnessEntry, Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { captureSessionFeedback, FEEDBACK_ACK, FEEDBACK_USAGE } from "../session-feedback.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionBusy, type SessionOrchestrator } from "../runtime/lifecycle.js"
import { buildGoalInitialPrompt, formatGoalStatus, GoalError } from "../runtime/goals.js"
import type { SenderProfile, WorkspaceMessages, WorkspaceReply, WorkspaceSessions } from "../workspace/messages.js"
import type { Admission, SlackCommand, SlackRequest } from "./inbox.js"
import {
  agentOptions, agentPickerReply, modelOptions, modelPickerReply, profileLine, profileListReply, profileNamePattern,
  profileOptions, type SessionProfile, type SlackClick, type SlackProfiles,
} from "./profiles.js"
import type { SlackThreadEvents } from "./thread.js"

export type SlackWorkspaceSessions = WorkspaceSessions
  & Partial<Pick<SessionOrchestrator, "switchHarness" | "listHarnesses" | "listEnabledHarnesses" | "goals">>
export type SlackModelCatalog = LiteLLMGateway["listModels"]

export const slackCommandHelp = [
  "Commands for this thread (send them bare, like `/model`, or tagged, like `@Moyai /model`):",
  "• `/model` — show this session’s agent and model, with a dropdown and a Save button to pick another model",
  "• `/model <model-id>` — use another model from the next turn",
  "• `/agent` — pick an agent from a dropdown and tap Save to switch (alias `/harness`)",
  "• `/agent <agent> [model-id]` — switch the coding agent; the thread continues in a linked session",
  "• `/profile` — your saved agent × model profiles, with a dropdown and a Save button to apply one",
  "• `/profile save <name>`, `/profile <name>`, `/profile delete <name>` — save, apply, or delete a profile",
  "• `/allow @teammate` and `/revoke @teammate` — change who can steer",
  "• `/flag <what you expected>` — flag this session for admin review",
  "• `/goal <objective>` — set a persistent goal (also `/goal status`, `/goal pause`, `/goal resume`, `/goal cancel`)",
  "• `/help` — show this list",
  "Send `@Moyai sleep` to pause replies in this thread. Mention me again to resume.",
  "No session yet? Mention me with `/model`, `/agent` or `/profile` to start one with that setup.",
].join("\n")

type OpeningCommand = SlackCommand & { action: "model" | "agent" | "profile" }

/** Commands that may open this thread's session when mentioned before one exists. */
export function opensSession(command: SlackCommand | undefined): command is OpeningCommand {
  return command?.action === "model" || command?.action === "agent"
    || (command?.action === "profile" && (command.op === "list" || command.op === "apply"))
}

const commandKeywords = new Set<string>(SLACK_COMMAND_KEYWORDS)
const profileOps = new Map<string, "save" | "delete">([
  ["save", "save"], ["delete", "delete"], ["remove", "delete"], ["rm", "delete"],
])
const modelIdMax = 512

/**
 * Parses a thread mention or a bare slash reply into a session command. Only
 * the keywords above are intercepted, so a slash prompt meant for the coding
 * agent still becomes a turn; a malformed known command replies with usage
 * instead of starting one.
 */
export function parseSlackCommand(rawText: string, botUserId?: string): SlackCommand | undefined {
  const trimmed = rawText.trim()
  const mention = /^<@([A-Z0-9]+)>\s+(\S[\s\S]*)$/.exec(trimmed)
  if (mention && mention[1] !== botUserId) return
  const commandText = mention ? mention[2].trim() : trimmed
  if (mention && commandText.toLowerCase() === "sleep") return { action: "sleep" }
  const [keyword, ...rest] = commandText.split(/\s+/)
  const slash = keyword.startsWith("/")
  // Without the mention, only an explicit slash form is a command.
  if (!mention && !slash) return
  const action = (slash ? keyword.slice(1) : keyword).toLowerCase()
  if (!commandKeywords.has(action)) return
  if (action === "allow" || action === "revoke") {
    const target = rest.length === 1 ? /^<@([A-Z0-9]+)>$/i.exec(rest[0]) : null
    if (target) return { action, target: target[1] }
    return slash ? { action: "help" } : undefined
  }
  // "feedback" stays as a hidden alias; Slack's own /feedback slash command
  // shadows the bare form, so /flag is the documented spelling.
  if (action === "flag" || action === "feedback") {
    // Free text: keep the raw remainder (an empty one gets a usage reply).
    if (!slash) return
    return { action: "feedback", expectations: stripFeedbackQuotes(commandText.slice(keyword.length)) }
  }
  if (action === "goal") {
    if (!slash) return
    const body = commandText.slice(keyword.length).trim()
    if (!body || body.toLowerCase() === "status") return { action: "goal", op: "status" }
    const sub = body.toLowerCase()
    if (sub === "pause" || sub === "resume" || sub === "cancel") return { action: "goal", op: sub }
    return { action: "goal", op: "set", objective: body }
  }
  if (!slash) return
  // Slack may wrap a pasted identifier in code formatting.
  const args = rest.map(arg => {
    let start = 0
    let end = arg.length
    while (arg[start] === "`") start++
    while (end > start && arg[end - 1] === "`") end--
    return arg.slice(start, end)
  })
  if (args.every(arg => arg && !/[<>]/.test(arg))) {
    if (action === "model" && args.length <= 1) return { action: "model", modelId: args[0] }
    if ((action === "agent" || action === "harness") && args.length <= 2) {
      return { action: "agent", harnessId: args[0], modelId: args[1] }
    }
    if (action === "profile" || action === "profiles") {
      if (!args.length) return { action: "profile", op: "list" }
      const op = args.length === 2 ? profileOps.get(args[0].toLowerCase()) : undefined
      // A bare op word ("profile save") is missing its name and asks for usage.
      const name = (args.length === 1 && !profileOps.has(args[0].toLowerCase()) ? args[0] : op ? args[1] : "").toLowerCase()
      if (profileNamePattern.test(name)) return { action: "profile", op: op ?? "apply", name }
    }
  }
  return { action: "help" }
}

function chatSwitch(text: string) {
  const match = /^(?:please\s+)?(?:(?:switch|change)(?:\s+(?:(?:my|the|this)\s+)?(model|agent|harness))?\s+to|use)\s+([^\n]+?)[.!]?$/i.exec(text)
  if (!match) return
  const [, noun, selection] = match
  const kind = noun?.toLowerCase()
  const unquote = (value: string) => value.trim().replace(/^`([^`]+)`$/, "$1")
  if (kind === "model") return { kind, target: unquote(selection.split(/\s+with\s+/i, 1)[0]) }
  const [target, model, extra] = selection.split(/\s+with\s+(?:model\s+)?/i)
  if (extra !== undefined || (model !== undefined && !unquote(model))) return
  return { kind, target: unquote(target), model: model && unquote(model) }
}

type ChatSwitch = NonNullable<ReturnType<typeof chatSwitch>>

/** The full harness list resolves names; only the enabled slice can be offered or picked. */
interface HarnessCatalog {
  all: HarnessEntry[]
  enabled: HarnessEntry[]
}

function matchHarness(harnesses: HarnessEntry[], wanted: string) {
  return harnesses.find(harness =>
    [harness.id, harness.slug, harness.name].some(name => name.toLowerCase() === wanted.toLowerCase()))
}

const claudeTier = /^(?:haiku|sonnet|opus|fable)$/
const modelPath = (id: string) => id.toLowerCase().split("/")

function modelRelease(name: string) {
  const alias = name.endsWith("-latest")
  const numbers = name.split(/[-.@:]/).filter(token => /^\d+$/.test(token))
  const version = numbers.filter(token => token.length !== 8).map(Number)
  const date = Number(numbers.find(token => /^\d{8}$/.test(token)) ?? 0)
  return { alias, version, date }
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
  const releases = matches.map(id => ({ id, basename: modelPath(id).at(-1)! }))
  if (!releases.every(({ basename }) => /(?:^|\.)claude-/.test(basename))) return matches
  const ranked = releases.map(({ id, basename }) => ({ id, ...modelRelease(basename) }))
  ranked.sort((a, b) => {
    const concrete = Number(a.alias) - Number(b.alias)
    const preferred = Number(sameProvider(b.id)) - Number(sameProvider(a.id))
    if (concrete || preferred) return concrete || preferred
    if (!a.alias) {
      for (let index = 0; index < Math.max(a.version.length, b.version.length); index++) {
        const diff = (b.version[index] ?? 0) - (a.version[index] ?? 0)
        if (diff) return diff
      }
      if (a.date !== b.date) return b.date - a.date
    }
    return tieBreak(a.id, b.id)
  })
  return [ranked[0].id]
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
    private readonly profiles?: SlackProfiles,
  ) {}

  private allHarnesses() {
    return this.sessions.listHarnesses?.() ?? DEFAULT_HARNESSES
  }

  /** Pickers and switches offer only harnesses an admin has not disabled; names still resolve for all. */
  private async harnessCatalog(): Promise<HarnessCatalog> {
    const all = this.allHarnesses()
    return { all, enabled: await this.sessions.listEnabledHarnesses?.() ?? all }
  }

  private harnessName(catalog: HarnessCatalog, id: string) {
    return catalog.all.find(harness => harness.id === id)?.name ?? id
  }

  private available(catalog: HarnessCatalog) {
    return catalog.enabled.map(harness => `\`${harness.id}\``).join(", ")
  }

  private findHarness(catalog: HarnessCatalog, wanted: string) {
    return matchHarness(catalog.enabled, wanted)
  }

  /** The reply for a harness that exists but is switched off, or undefined when it is simply unknown. */
  private disabledRefusal(catalog: HarnessCatalog, wanted: string) {
    const disabled = matchHarness(catalog.all, wanted)
    if (!disabled || catalog.enabled.some(harness => harness.id === disabled.id)) return
    return `The ${disabled.name} agent is disabled by an administrator. Available agents: ${this.available(catalog)}.`
  }

  isChatCommand(text: string) {
    const chat = chatSwitch(text)
    return Boolean(chat && (chat.kind || matchHarness(this.allHarnesses(), chat.target)
      || (chat.model === undefined && claudeTier.test(chat.target.toLowerCase()))))
  }

  canResume({ command, message }: SlackRequest) {
    const text = message.text.trim()
    // Top-level /flag is routed as text, but is still a Slack control. Unknown
    // slash prompts such as /review belong to the agent.
    if (!text || command || parseSlackCommand(text) || this.isChatCommand(text)) return false
    // A single name like "use gpt-5" can resolve to a model only after sign-in.
    const chat = chatSwitch(text)
    return !chat || !!chat.model || /\s/.test(chat.target)
  }

  prepare(request: SlackRequest, sender: SenderProfile, isCurrent?: Admission["current"]) {
    const chat = !request.command ? chatSwitch(request.message.text) : undefined
    if (!request.command && !chat) return
    const opening = request.isMention && opensSession(request.command) ? request.command : undefined
    let selection: ReturnType<SlackSessionCommands["openingSelection"]> | undefined
    const select = opening ? () => selection ??= this.openingSelection(request, sender, opening) : undefined
    return {
      validateOpening: select,
      configure: (session?: Session) => this.run(request, sender, session, chat, isCurrent),
      openingSettings: chat && request.isMention ? async (defaultModel: string) => {
        const command = await this.resolveChatSwitch(await this.harnessCatalog(), chat, sender, defaultModel)
        if (!command || typeof command === "string") return command
        return command.action === "agent"
          ? { harnessId: command.harnessId, modelId: command.modelId ?? defaultModel }
          : { modelId: command.modelId }
      } : select,
      openingCommand: opening ? (session: Session) => this.openThread(request, sender, session, opening) : undefined,
    }
  }

  /** Resolves the settings a mentioned command asks for, before this thread's session exists. */
  private async openingSelection(
    request: SlackRequest, sender: SenderProfile, command: OpeningCommand,
  ): Promise<Partial<Pick<Session, "harnessId" | "modelId">> | string> {
    if (command.action === "model") {
      if (!command.modelId) return {}
      if (command.modelId.length > modelIdMax) return "That model id is too long."
      return { modelId: command.modelId }
    }
    const catalog = await this.harnessCatalog()
    if (command.action === "agent") {
      if (!command.harnessId) return {}
      const target = this.findHarness(catalog, command.harnessId)
      if (!target) {
        return this.disabledRefusal(catalog, command.harnessId)
          ?? `I don’t know the agent \`${command.harnessId}\`. Available agents: ${this.available(catalog)}.`
      }
      if (command.modelId && command.modelId.length > modelIdMax) return "That model id is too long."
      return { harnessId: target.id, ...(command.modelId ? { modelId: command.modelId } : {}) }
    }
    if (command.op !== "apply") return {}
    if (!this.profiles) return "Profiles aren’t available here."
    const profile = await this.profiles.get(request.installation, sender.account.userId, command.name)
    if (!profile) return `No profile named \`${command.name}\`. Send \`/profile\` to see yours.`
    const target = this.findHarness(catalog, profile.harnessId)
    if (!target) {
      return this.disabledRefusal(catalog, profile.harnessId)
        ?? `This profile uses the agent \`${profile.harnessId}\`, which isn’t available anymore.`
    }
    return { harnessId: target.id, modelId: profile.modelId }
  }

  /** Replies for a command that just opened this thread's session with its settings applied. */
  private async openThread(
    request: SlackRequest, sender: SenderProfile, session: Session, command: OpeningCommand,
  ): Promise<string | WorkspaceReply> {
    const catalog = await this.harnessCatalog()
    const link = withLink(this.sessionLink(session.id))
    const started = `Started a session running ${this.harnessName(catalog, session.harnessId)} with model ` +
      `\`${session.modelId}\`${link}.`
    const hint = "Reply in this thread to give it a task."
    const task = `${started} ${hint}`
    // Slack shows blocks instead of the fallback text when a picker is available.
    const ready = (reply: string | WorkspaceReply) => {
      if (typeof reply === "string" || !reply.blocks) return reply
      const text = `Session started${link}. ${hint}`
      return { ...reply, blocks: [...reply.blocks, { type: "section", text: { type: "mrkdwn", text } }] }
    }
    const { threadTs } = request
    if (!threadTs) return task
    const current = { harnessId: session.harnessId, modelId: session.modelId }
    if (command.action === "model") {
      return command.modelId ? task : ready(await this.modelPicker(threadTs, sender, session, catalog, task))
    }
    if (command.action === "agent") {
      if (command.harnessId) return task
      return ready(agentPickerReply(`${task} Available agents: ${this.available(catalog)}.`, threadTs, current,
        catalog.enabled.map(({ id, name }) => ({ id, name })), id => this.harnessName(catalog, id)))
    }
    if (command.op === "apply") return task
    const list = await this.profile(request, sender, session, catalog, command)
    return typeof list === "string" ? `${task} ${list}` : ready({ ...list, text: `${task}\n${list.text}` })
  }

  private async resolveChatSwitch(catalog: HarnessCatalog, chat: ChatSwitch, sender: SenderProfile, currentModel: string) {
    const harness = chat.kind !== "model" && this.findHarness(catalog, chat.target)
    if (!harness && chat.kind !== "model") {
      const refusal = this.disabledRefusal(catalog, chat.target)
      if (refusal) return refusal
    }
    if (!harness && (chat.kind === "agent" || chat.kind === "harness")) {
      return `I don’t know the agent \`${chat.target}\`. Available agents: ${this.available(catalog)}.`
    }
    if (!harness && chat.model !== undefined) return
    const wanted = harness ? chat.model : chat.target
    const explicit = Boolean(chat.kind || harness || claudeTier.test(chat.target.toLowerCase()))
    let modelId: string | undefined
    if (wanted) {
      if (!explicit && /\s/.test(wanted)) return
      let models
      try {
        models = await this.listModels?.(sender.account.userId, sender.account.revision)
      } catch {
        return explicit ? "I couldn’t load your model catalog. Try again in a moment." : undefined
      }
      const matches = matchingModels([...new Set(models?.map(model => model.id))], wanted, currentModel)
      if (matches.length > 1) {
        if (chat.kind !== "model" && !harness) return
        return `Several models match \`${wanted}\`: ${matches.slice(0, 8).map(id => `\`${id}\``).join(", ")}. Use the exact model ID.`
      }
      if (!matches.length) return explicit ? `I couldn’t find model \`${wanted}\` in your catalog.` : undefined
      modelId = matches[0]
      if (modelId.length > modelIdMax) return "That model id is too long."
    }
    return harness ? { action: "agent", harnessId: harness.id, modelId } as const : { action: "model", modelId } as const
  }

  private async run(
    request: SlackRequest, sender: SenderProfile, session?: Session, chat?: ChatSwitch, isCurrent?: Admission["current"],
  ): Promise<string | WorkspaceReply | null | undefined> {
    const { installation, threadTs } = request
    let { command } = request
    if (command?.action === "feedback") {
      return session ? this.recordFeedback(session, command.expectations, request)
        : "Start a session in this thread first."
    }
    if (command?.action === "goal") {
      return session ? this.handleGoal(session, command, sender)
        : "Start a session in this thread first."
    }
    if (command && command.action !== "model" && command.action !== "agent" && command.action !== "profile") {
      return slackCommandHelp
    }
    if (!threadTs) return
    if (!session) {
      // A mentioned /model, /agent or /profile opens the session instead (openingCommand).
      if (!command || (request.isMention && opensSession(command))) return
      return opensSession(command)
        ? "Start a session in this thread first, or mention me with the command (like `@Moyai /model`) to start one."
        : "Start a session in this thread first."
    }
    const catalog = await this.harnessCatalog()
    if (chat) {
      const resolved = await this.resolveChatSwitch(catalog, chat, sender, session.modelId)
      if (await isCurrent?.() === false ||
        (await this.messages.profile(installation, sender.senderId))?.linkId !== sender.linkId) return null
      if (!resolved || typeof resolved === "string") return resolved
      command = resolved
    }
    if (!command) return
    if (command.action === "profile") return this.profile(request, sender, session, catalog, command)
    const current = `This session runs ${this.harnessName(catalog, session.harnessId)} with model \`${session.modelId}\`.`
    if (command.action === "model") {
      return command.modelId ? this.setModel(session.id, session.modelId, command.modelId) : this.modelPicker(threadTs, sender, session, catalog, current)
    }
    if (!command.harnessId) {
      return agentPickerReply(`${current} Available agents: ${this.available(catalog)}.`, threadTs,
        { harnessId: session.harnessId, modelId: session.modelId },
        catalog.enabled.map(({ id, name }) => ({ id, name })), id => this.harnessName(catalog, id))
    }
    const target = this.findHarness(catalog, command.harnessId)
    if (!target) {
      return this.disabledRefusal(catalog, command.harnessId)
        ?? `I don’t know the agent \`${command.harnessId}\`. Available agents: ${this.available(catalog)}.`
    }
    if (target.id === session.harnessId) {
      if (command.modelId) return this.setModel(session.id, session.modelId, command.modelId)
      return `${current} Pick a different agent to switch: ${this.available(catalog)}.`
    }
    return this.switchTo(request, sender.senderId, session, target, command.modelId, sender.account.revision)
  }

  private async switchTo(
    request: Pick<SlackRequest, "installation" | "channel" | "threadTs">,
    senderId: string, session: Session, target: HarnessEntry, modelId: string | undefined, loginRevision?: string,
  ): Promise<string> {
    const { installation, channel, threadTs } = request
    if (!this.sessions.switchHarness || !threadTs) return "Switching agents isn’t available here."
    let linked
    try {
      linked = await this.sessions.switchHarness({
        sessionId: session.id, harnessId: target.id, modelId, userId: session.userId,
        loginRevision,
      })
    } catch (error) {
      if (error instanceof SessionBusy) return `${error.message} Try again after the current turn finishes.`
      // 4xx reasons (busy, already switched) are written for the requester.
      const statusCode = error instanceof Error && "statusCode" in error ? error.statusCode : undefined
      if (error instanceof Error && typeof statusCode === "number" && statusCode < 500) return error.message
      throw error
    }
    const rebound = await this.messages.rebindConversation(
      installation, senderId, session.userId, `${channel}:${threadTs}`, session.id, linked.id,
    )
    if (rebound) await this.threads.watch(installation, channel, threadTs, linked.id, senderId)
    const suffix = rebound ? " This thread now continues there." : ` Follow it in Moyai; this thread stays on the previous session.`
    return `Switched to ${target.name} with model \`${linked.modelId}\` in a linked session${withLink(this.sessionLink(linked.id))}.${suffix}`
  }

  /** Files a /flag report for this thread's session. Any linked sender in the thread may report. */
  async recordFeedback(session: Session, expectations: string, request: SlackRequest) {
    const trimmed = expectations.trim().slice(0, FEEDBACK_EXPECTATIONS_MAX)
    if (!trimmed) return FEEDBACK_USAGE
    await captureSessionFeedback(this.store, session, {
      expectations: trimmed, reporter: request.userId, surface: "slack",
    }, `${request.installation}:${request.message.id}`)
    return FEEDBACK_ACK
  }

  // Warm the menu on /model and share one lookup across keystrokes. Each
  // suggestion still checks the current Slack link and conversation owner.
  private readonly catalogs = new Map<string, { until: number; models: Promise<Map<string, string>> }>()

  private pickerModels(sender: SenderProfile) {
    const { userId, teamId, revision } = sender.account
    const key = JSON.stringify([sender.linkId, userId, teamId, revision])
    const cached = this.catalogs.get(key)
    if (cached && cached.until > Date.now()) return cached.models
    if (this.catalogs.size >= 128) this.catalogs.delete(this.catalogs.keys().next().value!)
    const models = this.loadPickerModels(userId, revision)
    this.catalogs.set(key, { until: Date.now() + 30_000, models })
    void models.then(catalog => {
      if (!catalog.size && this.catalogs.get(key)?.models === models) this.catalogs.delete(key)
    })
    return models
  }

  private async loadPickerModels(userId: string, revision?: string) {
    try {
      const catalog = await this.listModels?.(userId, revision)
      const entries = (catalog ?? []).map(({ id, provider }) => [id, provider] as const)
      return new Map(entries.sort(([a], [b]) => a.localeCompare(b, "en")))
    } catch {
      return new Map<string, string>()
    }
  }

  async suggestions(installation: string, sender: SenderProfile, kind: SlackClick["kind"], query: string) {
    if (kind === "agent") return agentOptions((await this.harnessCatalog()).enabled, query)
    if (kind === "profile") {
      const profiles = await this.profiles?.all(installation, sender.account.userId)
      const catalog = await this.harnessCatalog()
      return profileOptions(profiles ?? {}, query, id => this.harnessName(catalog, id))
    }
    return modelOptions(await this.pickerModels(sender), query)
  }

  private async modelPicker(
    threadTs: string, sender: SenderProfile, session: Session, catalog: HarnessCatalog, fallback: string,
  ): Promise<string | WorkspaceReply> {
    const models = await this.pickerModels(sender)
    if (!models.size) return fallback
    return modelPickerReply(fallback, threadTs,
      { harnessId: session.harnessId, modelId: session.modelId }, [...models.keys()], id => this.harnessName(catalog, id))
  }

  /** Applies an agent button or model dropdown pick for the thread owner. */
  async applyPick(
    request: Pick<SlackRequest, "installation" | "channel" | "threadTs">,
    senderId: string, session: Session, pick: { harnessId: string } | { modelId: string }, loginRevision?: string,
  ): Promise<string> {
    if ("modelId" in pick) return this.setModel(session.id, session.modelId, pick.modelId)
    const catalog = await this.harnessCatalog()
    const target = this.findHarness(catalog, pick.harnessId)
    if (!target) {
      return this.disabledRefusal(catalog, pick.harnessId)
        ?? `I don’t know the agent \`${pick.harnessId}\`. Available agents: ${this.available(catalog)}.`
    }
    if (target.id === session.harnessId) {
      return `Already running ${target.name} with model \`${session.modelId}\`. Tap a different agent or pick a model.`
    }
    return this.switchTo(request, senderId, session, target, undefined, loginRevision)
  }

  /** Applies a saved profile for the thread owner; shared by the command and the picker's Save button. */
  async applyProfile(
    request: Pick<SlackRequest, "installation" | "channel" | "threadTs">,
    senderId: string, session: Session, profile: SessionProfile, loginRevision?: string,
  ): Promise<string> {
    const catalog = await this.harnessCatalog()
    const target = this.findHarness(catalog, profile.harnessId)
    if (!target) {
      return this.disabledRefusal(catalog, profile.harnessId)
        ?? `This profile uses the agent \`${profile.harnessId}\`, which isn’t available anymore.`
    }
    if (target.id === session.harnessId) return this.setModel(session.id, session.modelId, profile.modelId)
    return this.switchTo(request, senderId, session, target, profile.modelId, loginRevision)
  }

  private async profile(
    request: SlackRequest, sender: SenderProfile, session: Session, catalog: HarnessCatalog,
    command: SlackCommand & { action: "profile" },
  ): Promise<string | WorkspaceReply> {
    const { installation, threadTs } = request
    if (!this.profiles || !threadTs) return "Profiles aren’t available here."
    const { userId } = sender.account
    const name = (id: string) => this.harnessName(catalog, id)
    if (command.op === "save") {
      const saved: SessionProfile = { harnessId: session.harnessId, modelId: session.modelId }
      const refusal = await this.profiles.save(installation, userId, command.name, saved)
      return refusal ?? `Saved \`${command.name}\` → ${profileLine("", saved, name)}. ` +
        `Apply it anytime with \`/profile ${command.name}\` or from the \`/profile\` list.`
    }
    if (command.op === "delete") {
      return await this.profiles.remove(installation, userId, command.name)
        ? `Deleted profile \`${command.name}\`.`
        : `No profile named \`${command.name}\`.`
    }
    if (command.op === "apply") {
      const profile = await this.profiles.get(installation, userId, command.name)
      if (!profile) return `No profile named \`${command.name}\`. Send \`/profile\` to see yours.`
      return this.applyProfile(request, sender.senderId, session, profile, sender.account.revision)
    }
    const profiles = await this.profiles.all(installation, userId)
    return profileListReply(threadTs, { harnessId: session.harnessId, modelId: session.modelId }, profiles, name)
  }
  private async handleGoal(
    session: Session,
    command: SlackCommand & { action: "goal" },
    sender: SenderProfile,
  ): Promise<string> {
    const goals = this.sessions.goals
    if (!goals) return "Goal mode is not available here."
    const current = await this.store.getSession(session.id)
    if (!current) return "Start a session in this thread first."
    if (command.op === "status") {
      if (!current.goal) return "This session has no goal. Send `/goal <objective>` to set one."
      const wakes = await this.store.sessionWakes({ sessionId: current.id })
      return formatGoalStatus(current.goal, wakes.length)
    }
    try {
      if (command.op === "set") {
        const { goal } = await goals.setGoal(current.id, sender.account.userId, { objective: command.objective })
        let started = false
        try {
          await this.sessions.startTurn({
            sessionId: current.id,
            prompt: buildGoalInitialPrompt(goal),
            operationKey: `slack-goal-${Date.now()}`,
            userId: sender.account.userId,
            teamId: current.teamId,
          })
          started = true
        } catch (error) {
          if (!(error instanceof SessionBusy)) throw error
        }
        const suffix = started
          ? "Starting work now. Send `/goal status` to check progress or `/goal cancel` to stop."
          : "Goal saved and will apply on the next turn. Send `/goal status` to check progress."
        return `Goal set (${goal.budget.maxTurns} turn budget): ${goal.objective}\n${suffix}`
      }
      const { goal } = await goals.applyAction(current.id, sender.account.userId, command.op)
      return `Goal ${goal.state}: ${goal.objective}`
    } catch (error) {
      if (error instanceof GoalError) return error.message
      throw error
    }
  }

  private async setModel(sessionId: string, currentModelId: string, modelId: string) {
    if (modelId.length > modelIdMax) return "That model id is too long."
    if (modelId === currentModelId) return `Already using \`${modelId}\`.`
    const updated = await this.store.updateSession(sessionId, { modelId })
    if (!updated) return "Start a session in this thread first."
    return `Switching to \`${modelId}\` from the next turn. If the model id is wrong, the turn will fail — send \`/model\` to check.`
  }
}

function withLink(link: string | undefined) {
  return link ? ` ${link}` : ""
}
