import { DEFAULT_HARNESSES, FEEDBACK_EXPECTATIONS_MAX, profileNamePattern, ReasoningEffortSchema, SLACK_COMMAND_KEYWORDS, slackMessageUrl, stripFeedbackQuotes } from "@moyai/shared"
import type { HarnessEntry, ReasoningEffort, Session, SessionProfile } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { enabledHarnesses, readHarnessPolicy, type HarnessPolicyConfig, type HarnessSubject } from "../harness-policy.js"
import type { PostHogFeedback } from "../posthog-feedback.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import type { ProfileStore } from "../profiles.js"
import { SessionBusy, type SessionOrchestrator } from "../runtime/lifecycle.js"
import type { SenderProfile, WorkspaceMessages, WorkspaceReply, WorkspaceSessions } from "../workspace/messages.js"
import type { Admission, SlackCommand, SlackRequest } from "./inbox.js"
import {
  agentOptions, agentPickerReply, effortDefault, effortLabel, effortPickerReply, modelOptions, modelPickerReply,
  profileLine, profileListReply, profileOptions, type SlackClick,
} from "./profiles.js"
import { slackConversationId, unthreadedDM } from "./sync.js"
import type { SlackThreadEvents } from "./thread.js"
import type { GoalSummary } from "../runtime/goals.js"

export type SlackWorkspaceSessions = WorkspaceSessions
  & Partial<Pick<SessionOrchestrator, "switchHarness" | "listHarnesses" | "listEnabledHarnesses" | "goals" | "decideApproval" | "interruptSession">>
export type SlackModelCatalog = (
  userId: string, revision?: string, options?: { includeAutoRouterLabels?: boolean; fallback?: boolean },
) => ReturnType<LiteLLMGateway["listModels"]>
export type SlackEffortCatalog = (
  modelId: string, userId: string, revision?: string,
) => ReturnType<LiteLLMGateway["supportedEfforts"]>

export const slackCommandHelp = [
  "Commands for this session (send them bare, like `!model`, or tagged, like `@Moyai !model`; tagged commands also take `/`, like `@Moyai /model`):",
  "• `!model` — show this session’s harness and model, with a dropdown and a Save button to pick another model",
  "• `!model <model-id>` — use another model in this session from the next turn",
  "• `!harness` — pick a harness from a dropdown and tap Save to switch",
  "• `!harness <harness> [model-id]` — switch harnesses in this session when compatible",
  "• `!effort` — show this session’s reasoning effort, with a dropdown and a Save button when the model supports levels",
  "• `!effort <level>` — set the reasoning effort from the next turn; `!effort default` returns to the model’s default",
  "• `!profile` — your saved harness × model profiles, with a dropdown and a Save button to apply one",
  "• `!profile save <name>`, `!profile <name>`, `!profile delete <name>` — save, apply, or delete a profile",
  "• `!stop` — stop the running task; anyone who can steer this session can use it",
  "• `!allow @teammate` and `!revoke @teammate` — change who can steer",
  "• `!goal <objective>` — work an objective persistently until it is met; `!goal` or `!goal status`, `!goal pause`, `!goal resume`, `!goal cancel` to inspect or control it",
  "• `!pin` and `!unpin` — pin this session in your own Moyai sidebar, or remove the pin",
  "• `!flag <what you expected>` — send feedback to PostHog",
  "• `!help` — show this list",
  "Send `@Moyai sleep` to pause replies in this thread. I confirm with a 💤 reaction. Mention me again to resume.",
  "No session yet? Mention me with `!model`, `!harness` or `!profile` to start one with that setup.",
].join("\n")

type OpeningCommand = SlackCommand & { action: "model" | "agent" | "profile" }

/** Commands that may open this thread's session when mentioned before one exists. */
export function opensSession(command: SlackCommand | undefined): command is OpeningCommand {
  return command?.action === "model" || command?.action === "agent"
    || (command?.action === "profile" && (command.op === "list" || command.op === "apply"))
}

/** Commands that read or change what a session runs on. */
export function changesSettings(command: SlackCommand | undefined) {
  return command?.action === "model" || command?.action === "agent" || command?.action === "effort" || command?.action === "profile"
}

export const nothingRunning = "Nothing is running here. To stop a task, send `!stop` in its thread."

export const pinnedReply = (pinned: boolean) => pinned
  ? "Pinned in your Moyai sidebar." : "Unpinned. It’s still in your Moyai sidebar."

const commandKeywords = new Set<string>(SLACK_COMMAND_KEYWORDS)
const profileOps = new Map<string, "save" | "delete">([
  ["save", "save"], ["delete", "delete"], ["remove", "delete"], ["rm", "delete"],
])
const modelIdMax = 512

/**
 * Parses a mention or a bare prefixed message into a session command. Every
 * keyword takes `!` or `/`. `!` is the documented prefix because Slack
 * intercepts a bare /model before it reaches the bot; a tagged `@Moyai /model`
 * does arrive. Only the keywords above are intercepted, so a prefixed prompt
 * meant for the coding agent, such as /review, still becomes a turn; a
 * malformed known command replies with usage instead of starting one.
 */
export function parseSlackCommand(rawText: string, botUserId?: string): SlackCommand | undefined {
  const trimmed = rawText.trim()
  const mention = /^<@([A-Z0-9]+)>(?:\s+|(?=[!/]))(\S[\s\S]*)$/.exec(trimmed)
  if (mention && mention[1] !== botUserId) return
  const commandText = mention ? mention[2].trim() : trimmed
  if (mention && commandText.toLowerCase() === "sleep") return { action: "sleep" }
  const [keyword, ...rest] = commandText.split(/\s+/)
  const prefixed = keyword.startsWith("!") || keyword.startsWith("/")
  // Without the mention, only an explicit prefixed form is a command.
  if (!mention && !prefixed) return
  const action = (prefixed ? keyword.slice(1) : keyword).toLowerCase()
  if (!commandKeywords.has(action)) return
  if (action === "allow" || action === "revoke") {
    const target = rest.length === 1 ? /^<@([A-Z0-9]+)>$/i.exec(rest[0]) : null
    if (target) return { action, target: target[1] }
    return prefixed ? { action: "help" } : undefined
  }
  // "feedback" stays as a hidden alias of the documented "flag".
  if (action === "flag" || action === "feedback") {
    // Free text: keep the raw remainder (an empty one gets a usage reply).
    if (!prefixed) return
    return { action: "feedback", expectations: stripFeedbackQuotes(commandText.slice(keyword.length)) }
  }
  if (action === "goal") {
    if (!prefixed) return
    if (!rest.length) return { action: "goal", op: "status" }
    const op = rest.length === 1 ? rest[0].toLowerCase() : undefined
    if (op === "status" || op === "pause" || op === "resume" || op === "cancel") return { action: "goal", op }
    // `!goal <objective>` or `/goal <objective>` is a prompt for the agent, which creates the goal itself.
    return
  }
  if (!prefixed) return
  // `/pin the dependency versions` is a prompt for the agent.
  if (action === "pin" || action === "unpin") return rest.length ? undefined : { action: "pin", pinned: action === "pin" }
  // So is `/stop the staging server`.
  if (action === "stop") return rest.length ? undefined : { action: "stop" }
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
    if (action === "effort" && args.length <= 1) return { action: "effort", effort: args[0]?.toLowerCase() }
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

type SwitchRequest = Pick<SlackRequest, "installation" | "channel" | "threadTs">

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
    private readonly postHog: PostHogFeedback,
    private readonly listModels?: SlackModelCatalog,
    private readonly profiles?: ProfileStore,
    private readonly config?: HarnessPolicyConfig,
    private readonly listEfforts?: SlackEffortCatalog,
  ) {}

  private allHarnesses() {
    return this.sessions.listHarnesses?.() ?? DEFAULT_HARNESSES
  }

  /** Pickers and switches offer only harnesses an admin has not disabled; names still resolve for all. */
  private async harnessCatalog(subject: HarnessSubject): Promise<HarnessCatalog> {
    const all = this.allHarnesses()
    const { disabled } = await readHarnessPolicy(this.store, subject, this.config)
    return { all, enabled: await this.sessions.listEnabledHarnesses?.(disabled) ?? enabledHarnesses(all, disabled) }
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
    return `The ${disabled.name} harness is disabled by an administrator. Available harnesses: ${this.available(catalog)}.`
  }

  /** The session this chat uses now. Loading catalogs takes time, and a harness switch meanwhile can move the chat to a linked session. */
  private async currentSession(request: SwitchRequest, sender: SenderProfile, session: Session) {
    const { installation, channel, threadTs } = request
    return await this.messages.conversationSession(
      installation, sender.senderId, sender.account.userId, slackConversationId(channel, threadTs),
    ) ?? await this.store.getSession(session.id) ?? session
  }

  /** Why a switch was refused, plus the settings the session keeps. */
  private async refused(request: SwitchRequest, sender: SenderProfile, session: Session, problem: string) {
    const { harnessId, modelId } = await this.currentSession(request, sender, session)
    const name = this.allHarnesses().find(harness => harness.id === harnessId)?.name ?? harnessId
    return `${problem} Your session stays on ${name} with model \`${modelId}\`.`
  }

  isChatCommand(text: string) {
    const chat = chatSwitch(text)
    return Boolean(chat && (chat.kind || matchHarness(this.allHarnesses(), chat.target)
      || (chat.model === undefined && claudeTier.test(chat.target.toLowerCase()))))
  }

  canResume({ command, message }: SlackRequest) {
    const text = message.text.trim()
    // Top-level !flag is routed as text, but is still a Slack control.
    // Unmatched prompts such as /review belong to the agent.
    if (!text || command || parseSlackCommand(text) || this.isChatCommand(text)) return false
    // A single name like "use gpt-5" can resolve to a model only after sign-in.
    const chat = chatSwitch(text)
    return !chat || !!chat.model || /\s/.test(chat.target)
  }

  prepare(request: SlackRequest, sender: SenderProfile, isCurrent?: Admission["current"]) {
    const chat = !request.command ? chatSwitch(request.message.text) : undefined
    if (!request.command && !chat) return
    const opens = request.isMention || request.direct
    const opening = opens && opensSession(request.command) ? request.command : undefined
    let selection: ReturnType<SlackSessionCommands["openingSelection"]> | undefined
    const select = opening ? () => selection ??= this.openingSelection(sender, opening) : undefined
    return {
      validateOpening: select,
      configure: (session?: Session) => this.run(request, sender, session, chat, isCurrent),
      openingSettings: chat && opens ? async (defaultModel: string) => {
        const command = await this.resolveChatSwitch(await this.harnessCatalog(sender.account), chat, sender, defaultModel)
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
    sender: SenderProfile, command: OpeningCommand,
  ): Promise<Partial<Pick<Session, "harnessId" | "modelId">> | string> {
    if (command.action === "model") {
      if (!command.modelId) return {}
      const model = await this.resolveModel(sender, command.modelId)
      return "problem" in model ? model.problem : { modelId: model.modelId }
    }
    const catalog = await this.harnessCatalog(sender.account)
    if (command.action === "agent") {
      if (!command.harnessId) return {}
      const target = this.findHarness(catalog, command.harnessId)
      if (!target) {
        return this.disabledRefusal(catalog, command.harnessId)
          ?? `I don’t know the harness \`${command.harnessId}\`. Available harnesses: ${this.available(catalog)}.`
      }
      if (!command.modelId) return { harnessId: target.id }
      const model = await this.resolveModel(sender, command.modelId)
      return "problem" in model ? model.problem : { harnessId: target.id, modelId: model.modelId }
    }
    if (command.op !== "apply") return {}
    if (!this.profiles) return "Profiles aren’t available here."
    const profile = await this.profiles.get(sender.account.userId, command.name)
    if (!profile) return `No profile named \`${command.name}\`. Send \`!profile\` to see yours.`
    const target = this.findHarness(catalog, profile.harnessId)
    if (!target) {
      return this.disabledRefusal(catalog, profile.harnessId)
        ?? `This profile uses the harness \`${profile.harnessId}\`, which isn’t available anymore.`
    }
    const model = await this.resolveModel(sender, profile.modelId)
    return "problem" in model ? model.problem : { harnessId: target.id, modelId: model.modelId }
  }

  /** Replies for a command that just opened this thread's session with its settings applied. */
  private async openThread(
    request: SlackRequest, sender: SenderProfile, session: Session, command: OpeningCommand,
  ): Promise<string | WorkspaceReply> {
    const catalog = await this.harnessCatalog(sender.account)
    const link = withLink(this.sessionLink(session.id))
    const started = `Started a session running ${this.harnessName(catalog, session.harnessId)} with model ` +
      `\`${session.modelId}\`${link}.`
    const { channel, threadTs, ts, direct } = request
    const originalCommand = threadTs === ts ? slackMessageUrl(channel, ts) : undefined
    const hint = (thread: string) => direct && !threadTs ? "Send a message here to give it a task." : `Reply in ${thread} to give it a task.`
    const task = `${started} ${hint(originalCommand ? `the thread on [your original command](${originalCommand})` : "this thread")}`
    // Slack shows blocks instead of the fallback text when a picker is available.
    const ready = (reply: string | WorkspaceReply): string | WorkspaceReply => {
      if (typeof reply === "string" || !reply.blocks) return reply
      const thread = originalCommand ? `the thread on <${originalCommand}|your original command>` : "this thread"
      const text = `Session started${link}. ${hint(thread)}`
      return { ...reply, blocks: [...reply.blocks, { type: "section", text: { type: "mrkdwn", text } }] }
    }
    const scope = controlScope(request)
    if (!scope) return task
    const current = { harnessId: session.harnessId, modelId: session.modelId }
    if (command.action === "model") {
      return command.modelId ? task : ready(await this.modelPicker(scope, sender, session, catalog, task))
    }
    if (command.action === "agent") {
      if (command.harnessId) return task
      return ready(agentPickerReply(`${task} Available harnesses: ${this.available(catalog)}.`, scope, current,
        catalog.enabled.map(({ id, name }) => ({ id, name })), id => this.harnessName(catalog, id)))
    }
    if (command.op === "apply") return task
    const list = await this.profile(request, sender, session, catalog, command)
    if (!list) return task
    return typeof list === "string" ? `${task} ${list}` : ready({ ...list, text: `${task}\n${list.text}` })
  }

  private async resolveChatSwitch(catalog: HarnessCatalog, chat: ChatSwitch, sender: SenderProfile, currentModel: string) {
    const harness = chat.kind !== "model" && this.findHarness(catalog, chat.target)
    if (!harness && chat.kind !== "model") {
      const refusal = this.disabledRefusal(catalog, chat.target)
      if (refusal) return refusal
    }
    if (!harness && (chat.kind === "agent" || chat.kind === "harness")) {
      return `I don’t know the harness \`${chat.target}\`. Available harnesses: ${this.available(catalog)}.`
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
        return severalModels(wanted, matches)
      }
      if (!matches.length) return explicit ? unknownModel(wanted) : undefined
      modelId = matches[0]
      if (modelId.length > modelIdMax) return "That model id is too long."
    }
    return harness ? { action: "agent", harnessId: harness.id, modelId } as const : { action: "model", modelId } as const
  }

  /**
   * Turns a typed model name into the one gateway ID it means, so a name
   * without its provider prefix works. An unreadable catalog can't prove a
   * name wrong, so the typed ID is kept.
   */
  private async resolveModel(
    sender: SenderProfile, wanted: string, currentModel = "",
  ): Promise<{ modelId: string; known: boolean } | { problem: string }> {
    if (wanted.length > modelIdMax) return { problem: "That model id is too long." }
    const models = await this.listModels?.(sender.account.userId, sender.account.revision, { fallback: false }).catch(() => undefined)
    if (!models?.length) return { modelId: wanted, known: false }
    const matches = matchingModels([...new Set(models.map(model => model.id))], wanted, currentModel)
    if (matches.length === 1) return { modelId: matches[0], known: true }
    return { problem: matches.length ? severalModels(wanted, matches) : unknownModel(wanted) }
  }

  /** Why this session's next turn can't run, or undefined. An unreadable catalog proves nothing, so the turn goes ahead. */
  async turnProblem(owner: SenderProfile, session: Session, threaded: boolean): Promise<string | undefined> {
    // A bot's model and harness belong to its owner, not to this person.
    if (session.botId) return
    const retry = (command: string) =>
      `${threaded ? "In the thread, the" : "The"} session owner can send \`${command}\` to pick another. Then send your message again.`
    const catalog = await this.harnessCatalog(session)
    const refusal = this.disabledRefusal(catalog, session.harnessId)
    if (refusal) return `I didn’t start this. ${refusal} ${retry("!harness")}`
    const models = await this.listModels?.(owner.account.userId, owner.account.revision, { fallback: false }).catch(() => undefined)
    if (!models?.length || models.some(model => model.id === session.modelId)) return
    return `I didn’t start this. This session uses model \`${session.modelId}\`, which isn’t in the owner’s catalog. ${retry("!model")}`
  }

  private async run(
    request: SlackRequest, sender: SenderProfile, session?: Session, chat?: ChatSwitch, isCurrent?: Admission["current"],
  ): Promise<string | WorkspaceReply | null | undefined> {
    const { installation, direct } = request
    let { command } = request
    if (direct && (command?.action === "allow" || command?.action === "revoke")) {
      return "Our direct messages are private, so only you can steer here. Use this in a channel thread instead."
    }
    const startFirst = direct ? "Send me a task first to start a session." : "Start a session in this thread first."
    if (command?.action === "feedback") {
      return session ? this.sendFeedback(session, command.expectations, sender, request)
        : startFirst
    }
    if (command?.action === "goal") {
      return session ? this.goalCommand(session, command.op) : startFirst
    }
    if (command?.action === "pin") {
      return session ? this.pin(session, sender, command.pinned) : startFirst
    }
    if (command && !changesSettings(command)) return slackCommandHelp
    const scope = controlScope(request)
    if (!scope) return
    if (!session) {
      // A mentioned !model, !harness or !profile opens the session instead (openingCommand).
      if (!command || ((request.isMention || direct) && opensSession(command))) return
      return opensSession(command)
        ? "Start a session in this thread first, or mention me with the command (like `@Moyai !model`) to start one."
        : startFirst
    }
    const catalog = await this.harnessCatalog(sender.account)
    let known = Boolean(chat)
    // Loading the catalog takes time, so the request can be withdrawn or unlinked meanwhile.
    const stale = async () => await isCurrent?.() === false ||
      (await this.messages.profile(installation, sender.senderId))?.linkId !== sender.linkId
    if (chat) {
      const resolved = await this.resolveChatSwitch(catalog, chat, sender, session.modelId)
      if (await stale()) return null
      if (!resolved) return
      if (typeof resolved === "string") return this.refused(request, sender, session, resolved)
      command = resolved
    } else if ((command?.action === "model" || command?.action === "agent") && command.modelId && command.modelId !== session.modelId) {
      const model = await this.resolveModel(sender, command.modelId, session.modelId)
      if (await stale()) return null
      if ("problem" in model) {
        const refusal = await this.refused(request, sender, session, model.problem)
        return withNotice(refusal, await this.modelPicker(scope, sender, await this.currentSession(request, sender, session), catalog, refusal))
      }
      known = model.known
      command = { ...command, modelId: model.modelId }
    }
    if (!command) return
    if (command.action === "profile") return this.profile(request, sender, session, catalog, command, stale)
    if (command.action === "effort") {
      return command.effort !== undefined
        ? this.setEffort(session, command.effort, sender)
        : this.effortPicker(scope, sender, session)
    }
    const current = `This session runs ${this.harnessName(catalog, session.harnessId)} with model \`${session.modelId}\`.`
    if (command.action === "model") {
      return command.modelId ? this.setModel(session, command.modelId, known) : this.modelPicker(scope, sender, session, catalog, current)
    }
    if (!command.harnessId) {
      return agentPickerReply(`${current} Available harnesses: ${this.available(catalog)}.`, scope,
        { harnessId: session.harnessId, modelId: session.modelId },
        catalog.enabled.map(({ id, name }) => ({ id, name })), id => this.harnessName(catalog, id))
    }
    const target = this.findHarness(catalog, command.harnessId)
    if (!target) {
      return this.refused(request, sender, session, this.disabledRefusal(catalog, command.harnessId)
        ?? `I don’t know the harness \`${command.harnessId}\`. Available harnesses: ${this.available(catalog)}.`)
    }
    if (target.id === session.harnessId) {
      if (command.modelId) return this.setModel(session, command.modelId, known)
      return `${current} Pick a different harness to switch: ${this.available(catalog)}.`
    }
    return this.switchTo(request, sender.senderId, session, target, command.modelId, sender.account.revision)
  }

  private async switchTo(
    request: SwitchRequest,
    senderId: string, session: Session, target: HarnessEntry, modelId: string | undefined, loginRevision?: string,
  ): Promise<string> {
    const { installation, channel, threadTs } = request
    if (!this.sessions.switchHarness || !controlScope(request)) return "Switching harnesses isn’t available here."
    let linked
    try {
      linked = await this.sessions.switchHarness({
        sessionId: session.id, harnessId: target.id, modelId, userId: session.userId,
        loginRevision, inPlace: true,
      })
    } catch (error) {
      if (error instanceof SessionBusy) return `${error.message} Try again after the current turn finishes.`
      // 4xx reasons (busy, already switched) are written for the requester.
      const statusCode = error instanceof Error && "statusCode" in error ? error.statusCode : undefined
      if (error instanceof Error && typeof statusCode === "number" && statusCode < 500) return error.message
      throw error
    }
    if (linked.id === session.id) return `Switched to ${target.name} with model \`${linked.modelId}\` in this session${withLink(this.sessionLink(session.id))}.`
    const rebound = await this.messages.rebindConversation(
      installation, senderId, session.userId, slackConversationId(channel, threadTs), session.id, linked.id,
    )
    if (rebound && threadTs && !channel.startsWith("D")) await this.threads.watch(installation, channel, threadTs, linked.id, senderId)
    const here = threadTs ? "This thread" : "This chat"
    const suffix = rebound ? ` ${here} now continues there.` : ` Follow it in Moyai; ${here.toLowerCase()} stays on the previous session.`
    return `Switched to ${target.name} with model \`${linked.modelId}\` in a linked session${withLink(this.sessionLink(linked.id))}.${suffix}`
  }

  /** Owner controls for this session's persistent goal; the agent creates goals via goal_create. */
  private async goalCommand(session: Session, op: "status" | "pause" | "resume" | "cancel"): Promise<string> {
    const goals = this.sessions.goals
    if (!goals) return "Goals aren’t available here."
    const missing = "No goal in this session. Ask for one with `!goal <objective>`."
    if (op === "status") {
      const goal = await goals.status(session.id)
      return goal ? formatGoal(goal) : missing
    }
    const result = op === "pause" ? await goals.pause(session)
      : op === "resume" ? await goals.resume(session) : await goals.cancel(session)
    if (result === null) return missing
    if (typeof result === "string") return result
    return op === "pause" ? "Goal paused; no checks run until `!goal resume`."
      : op === "resume" ? "Goal resumed; it checks again now."
        : "Goal cancelled."
  }

  /**
   * Stops the active run, like Stop task in the web app. Callers check that the
   * sender may steer. They run this while routing, because a follow-up waiting
   * for the same run would otherwise hold the stop behind it.
   */
  async stop({ installation, message }: Pick<SlackRequest, "installation" | "message">, owner: SenderProfile, conversationId: string) {
    const failed = "I couldn’t stop the task. Try again, or use Stop task in Moyai."
    const session = await this.messages.conversationSession(installation, owner.senderId, owner.account.userId, conversationId)
    if (!session || session.teamId !== owner.account.teamId) return nothingRunning
    // The inbox repeats a request whose reply was not delivered. By then a newer task may be running, so each request stops at most once.
    if (!await this.store.recordWebhookDelivery(`slack:stop:${installation}:${message.id}`, "slack")) {
      return "I already handled that stop. If a task is still running, send `!stop` again."
    }
    try {
      if (await this.sessions.interruptSession?.(session.id)) return "Stopping the task."
    } catch {
      return failed
    }
    // The runner can also refuse the interrupt while the task is still open.
    const runs = await this.store.listRuns(session.id)
    return runs.some(({ status }) => status === "queued" || status === "running" || status === "waiting_approval") ? failed : nothingRunning
  }

  /** A pin belongs to the person who sent the command, not to the session's owner. */
  async pin(session: Pick<Session, "id">, sender: SenderProfile, pinned: boolean) {
    if (!await this.store.pinSession(session.id, sender.account.userId, pinned)) return "This session is no longer available."
    return pinnedReply(pinned)
  }

  async sendFeedback(session: Session, expectations: string, sender: SenderProfile, request: SlackRequest) {
    const trimmed = expectations.trim().slice(0, FEEDBACK_EXPECTATIONS_MAX)
    if (!trimmed) return "Add what you expected: `!flag <what should have happened>`."
    const receipt = `slack:feedback:${request.installation}:${request.message.id}`
    try {
      if (await this.store.hasWebhookDelivery(receipt)) return "Thanks for your feedback."
      const outcome = await this.postHog.capture(session, {
        expectations: trimmed, userId: sender.account.userId, surface: "slack",
      })
      if (outcome === "sent") {
        await this.store.recordWebhookDelivery(receipt, "slack").catch(() => {})
        return "Thanks for your feedback."
      }
      if (outcome === "disabled") return "PostHog feedback is not enabled."
    } catch {
      return "Couldn’t send feedback to PostHog. Try again."
    }
    return "Couldn’t send feedback to PostHog. Try again."
  }

  // Warm the menu on !model and share one lookup across keystrokes. Each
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

  async suggestions(sender: SenderProfile, kind: SlackClick["kind"], query: string) {
    // The effort picker lists its static options inline; nothing to suggest.
    if (kind === "effort") return { options: [] }
    if (kind === "agent") return agentOptions((await this.harnessCatalog(sender.account)).enabled, query)
    if (kind === "profile") {
      const profiles = await this.profiles?.all(sender.account.userId)
      const catalog = await this.harnessCatalog(sender.account)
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
      { harnessId: session.harnessId, modelId: session.modelId }, models, id => this.harnessName(catalog, id))
  }

  /** Applies an agent button, model dropdown or effort dropdown pick for the thread owner. */
  async applyPick(
    request: SwitchRequest,
    sender: SenderProfile, session: Session,
    pick: { harnessId: string } | { modelId: string } | { effort: ReasoningEffort | typeof effortDefault },
  ): Promise<string> {
    if ("effort" in pick) return this.setEffort(session, pick.effort, sender)
    if ("modelId" in pick) return this.setModel(session, pick.modelId, true)
    const catalog = await this.harnessCatalog(sender.account)
    const target = this.findHarness(catalog, pick.harnessId)
    if (!target) {
      return this.refused(request, sender, session, this.disabledRefusal(catalog, pick.harnessId)
        ?? `I don’t know the harness \`${pick.harnessId}\`. Available harnesses: ${this.available(catalog)}.`)
    }
    if (target.id === session.harnessId) {
      return `Already running ${target.name} with model \`${session.modelId}\`. Tap a different harness or pick a model.`
    }
    return this.switchTo(request, sender.senderId, session, target, undefined, sender.account.revision)
  }

  /** Applies a saved profile for the thread owner; shared by the command and the picker's Save button. */
  async applyProfile(
    request: SwitchRequest,
    sender: SenderProfile, session: Session, profile: SessionProfile, stale?: () => Promise<boolean>,
  ): Promise<string | null> {
    const catalog = await this.harnessCatalog(session)
    const target = this.findHarness(catalog, profile.harnessId)
    if (!target) {
      return this.refused(request, sender, session, this.disabledRefusal(catalog, profile.harnessId)
        ?? `This profile uses the harness \`${profile.harnessId}\`, which isn’t available anymore.`)
    }
    const model = await this.resolveModel(sender, profile.modelId, session.modelId)
    if (await stale?.()) return null
    if ("problem" in model) return this.refused(request, sender, session, model.problem)
    // The session's model can change while the catalog loads.
    const latest = await this.store.getSession(session.id)
    if (!latest) return null
    if (target.id === latest.harnessId) return this.setModel(latest, model.modelId, model.known)
    return this.switchTo(request, sender.senderId, latest, target, model.modelId, sender.account.revision)
  }

  private async profile(
    request: SlackRequest, sender: SenderProfile, session: Session, catalog: HarnessCatalog,
    command: SlackCommand & { action: "profile" }, stale?: () => Promise<boolean>,
  ): Promise<string | WorkspaceReply | null> {
    const scope = controlScope(request)
    if (!this.profiles || !scope) return "Profiles aren’t available here."
    const { userId } = sender.account
    const name = (id: string) => this.harnessName(catalog, id)
    if (command.op === "save") {
      const saved: SessionProfile = { harnessId: session.harnessId, modelId: session.modelId }
      await this.profiles.save(userId, command.name, saved)
      return `Saved \`${command.name}\` → ${profileLine("", saved, name)}. ` +
        `Apply it anytime with \`!profile ${command.name}\` or from the \`!profile\` list.`
    }
    if (command.op === "delete") {
      return await this.profiles.remove(userId, command.name)
        ? `Deleted profile \`${command.name}\`.`
        : `No profile named \`${command.name}\`.`
    }
    if (command.op === "apply") {
      const profile = await this.profiles.get(userId, command.name)
      if (!profile) return `No profile named \`${command.name}\`. Send \`!profile\` to see yours.`
      return this.applyProfile(request, sender, session, profile, stale)
    }
    const profiles = await this.profiles.all(userId)
    return profileListReply(scope, { harnessId: session.harnessId, modelId: session.modelId }, profiles, name)
  }
  private async modelEfforts(session: Session, sender: SenderProfile) {
    const efforts = await this.listEfforts?.(session.modelId, sender.account.userId, sender.account.revision)
      .catch(() => undefined)
    if (!efforts) return "I couldn’t confirm which effort levels this model supports. Try `!effort` again later."
    if (!efforts.length) return "This model doesn’t declare effort levels, so there’s nothing to pick."
    return efforts
  }

  private effortStatus(session: Session, efforts: ReasoningEffort[]) {
    return session.reasoningEffort && efforts.includes(session.reasoningEffort)
      ? `This session runs \`${session.modelId}\` at *${effortLabel(session.reasoningEffort)}* reasoning effort.`
      : `This session runs \`${session.modelId}\` at the model’s default reasoning effort.`
  }

  private async effortPicker(threadTs: string, sender: SenderProfile, session: Session): Promise<string | WorkspaceReply> {
    const efforts = await this.modelEfforts(session, sender)
    if (typeof efforts === "string") return efforts
    return effortPickerReply(this.effortStatus(session, efforts), threadTs, session.reasoningEffort ?? null, efforts)
  }

  /** Sets or clears this session's reasoning effort; `default` returns to the model's own default. */
  private async setEffort(session: Session, raw: string, sender: SenderProfile): Promise<string> {
    if (raw === effortDefault || raw === "off" || raw === "none" || raw === "reset") {
      if (!session.reasoningEffort) return "Already using the model’s default reasoning effort."
      const updated = await this.store.updateSession(session.id, { reasoningEffort: null })
      if (!updated) return "Start a session in this thread first."
      return "Back to the model’s default reasoning effort from the next turn."
    }
    const parsed = ReasoningEffortSchema.safeParse(raw)
    const efforts = await this.modelEfforts(session, sender)
    if (typeof efforts === "string") return efforts
    const offered = efforts.map(level => `\`${level}\``).join(", ")
    if (!parsed.success) return `I don’t know the effort \`${raw}\`. Use ${offered}, or \`default\`.`
    if (!efforts.includes(parsed.data)) {
      return `\`${session.modelId}\` takes ${offered}. Pick one of those, or \`default\`.`
    }
    if (parsed.data === session.reasoningEffort) return `Already using *${effortLabel(parsed.data)}* reasoning effort.`
    const updated = await this.store.updateSession(session.id, { reasoningEffort: parsed.data })
    if (!updated) return "Start a session in this thread first."
    return `Using *${effortLabel(parsed.data)}* reasoning effort from the next turn. Send \`!effort default\` to undo.`
  }

  private async setModel(session: Session, modelId: string, known: boolean) {
    if (modelId.length > modelIdMax) return "That model id is too long."
    if (modelId === session.modelId) return `Already using \`${modelId}\`.`
    // A level picked for the previous model may not exist on this one.
    const updated = await this.store.updateSession(session.id, { modelId, reasoningEffort: null })
    if (!updated) return "Start a session in this thread first."
    const resetNote = session.reasoningEffort ? " Reasoning effort is back to the model’s default." : ""
    return `Switching to \`${modelId}\` from the next turn.${resetNote}${known ? "" : " If the model id is wrong, the turn will fail — send `!model` to check."}`
  }
}

/** Ties a dropdown to its conversation: the thread, or the DM itself when there is none. */
function controlScope({ channel, threadTs }: Pick<SlackRequest, "channel" | "threadTs">) {
  return threadTs ?? (channel.startsWith("D") ? unthreadedDM : undefined)
}

const unknownModel = (wanted: string) => `I couldn’t find model \`${wanted}\` in your catalog.`
const severalModels = (wanted: string, matches: string[]) =>
  `Several models match \`${wanted}\`: ${matches.slice(0, 8).map(id => `\`${id}\``).join(", ")}. Use the exact model ID.`

/** Slack shows blocks instead of the fallback text, so a notice above a dropdown needs its own block. */
function withNotice(notice: string, reply: string | WorkspaceReply): string | WorkspaceReply {
  if (typeof reply === "string" || !reply.blocks) return reply
  return { ...reply, blocks: [{ type: "section", text: { type: "mrkdwn", text: notice } }, ...reply.blocks] }
}

function withLink(link: string | undefined) {
  return link ? ` ${link}` : ""
}

function formatGoal(goal: GoalSummary) {
  return [
    `Goal (${goal.state}): ${goal.objective}`,
    `Done when:\n${goal.criteria.map(criterion =>
      `• ${criterion.status === "passed" ? "✅" : criterion.status === "failed" ? "❌" : "⬜"} ${criterion.text}${criterion.evidence ? ` — ${criterion.evidence}` : ""}`).join("\n")}`,
    goal.note ? `Latest note: ${goal.note}` : "",
    `Working turns used: ${goal.maxTicks === null ? goal.ticks : `${goal.ticks}/${goal.maxTicks}`}${goal.expiresAt === null ? "" : ` · expires ${goal.expiresAt.slice(0, 16).replace("T", " ")} UTC`}`,
  ].filter(Boolean).join("\n")
}
