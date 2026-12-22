import type { Button, ContextBlock, ExternalSelect, KnownBlock, PlainTextOption, SectionBlock, StaticSelect } from "@slack/web-api"
import { profileHarnessPattern, profileModelPattern, profileNamePattern, ReasoningEffortSchema, type ReasoningEffort, type SessionProfile } from "@moyai/shared"
import type { WorkspaceReply } from "../workspace/messages.js"
import { signInBlock } from "./cards.js"

export const profileActionBlock = "moyai_profile"
export const pickAgentBlock = "moyai_pick"
export const pickModelBlock = "moyai_pick_model"
export const pickEffortBlock = "moyai_pick_effort"
/** The picker's "back to the model default" choice; never a real effort level. */
export const effortDefault = "default"
export const slackInteractionBodyLimit = 1_048_576
const slackTs = /^\d+\.\d+$/
// Slack caps each suggestion response at 100 options and option values at 150 characters.
const selectOptionLimit = 100
const selectValueMax = 150
const selectTextMax = 75
const messageBlockLimit = 50

export function profileLine(name: string, profile: SessionProfile, harnessName: (id: string) => string) {
  return `${harnessName(profile.harnessId)} · \`${profile.modelId}\`` +
    (name ? ` (\`${name}\`)` : "")
}

function plainText(text: string) {
  return { type: "plain_text" as const, text: text.length > selectTextMax ? `…${text.slice(-selectTextMax + 1)}` : text }
}

function nowRunning(current: SessionProfile, harnessName: (id: string) => string): SectionBlock {
  return {
    type: "section",
    text: { type: "mrkdwn", text: `Now running *${harnessName(current.harnessId)}* · \`${current.modelId}\`` },
  }
}

const saveButton: Button = {
  type: "button",
  action_id: "save",
  style: "primary",
  text: { type: "plain_text", text: "Save" },
}

function picker(
  block: keyof typeof pickers, threadTs: string, active: PlainTextOption | undefined, hint: string,
  choices?: Pick<StaticSelect, "options" | "option_groups"> & { show_search_input?: boolean },
): KnownBlock[] {
  const { select, kind } = pickers[block]
  const common = {
    action_id: select,
    placeholder: plainText(kind === "effort" ? "Pick an effort…" : `Search ${kind === "agent" ? "harnesses" : `${kind}s`}…`),
    ...(active && { initial_option: active }),
  }
  const menu: ExternalSelect | StaticSelect = choices
    ? { ...common, type: "static_select", ...choices }
    : { ...common, type: "external_select", min_query_length: 0 }
  return [
    { type: "actions", block_id: `${block}:${threadTs}`, elements: [menu, saveButton] },
    { type: "context", elements: [{ type: "mrkdwn", text: hint }] },
  ]
}

function option(value: string, label = value): PlainTextOption {
  return { text: plainText(label), value }
}

// Match the full catalog before limiting results. Exact IDs must stay reachable
// even when hundreds of other IDs contain the same text.
function matches<T>(items: T[], query: string, fields: (item: T) => string[]) {
  const search = query.trim().toLowerCase()
  const terms = search.split(/\s+/)
  const exact: T[] = [], aliases: T[] = [], partial: T[] = []
  for (const item of items) {
    const keys = fields(item).map(key => key.toLowerCase())
    if (keys[0] === search) exact.push(item)
    else if (keys.includes(search)) aliases.push(item)
    else if (terms.every(term => keys.some(key => key.includes(term)))) partial.push(item)
  }
  return [...exact, ...aliases, ...partial].slice(0, selectOptionLimit)
}

type Agent = { id: string; name: string; slug?: string }

export function agentOptions(agents: Agent[], query: string) {
  const results = matches(agents, query, agent => [agent.id, agent.name, agent.slug ?? agent.id])
  return { options: results.map(agent => option(agent.id, agent.name)) }
}

export function profileOptions(profiles: Record<string, SessionProfile>, query: string, harnessName: (id: string) => string) {
  const names = Object.keys(profiles).sort((a, b) => a.localeCompare(b, "en"))
  const results = matches(names, query, name => {
    const { harnessId, modelId } = profiles[name]
    return [name, harnessId, harnessName(harnessId), modelId]
  })
  return { options: results.map(name => option(name)) }
}

function selectable(id: string) {
  return id.length <= selectValueMax && profileModelPattern.test(id)
}

function modelOption(id: string) {
  const slash = id.indexOf("/")
  return option(id, slash > 0 ? id.slice(slash + 1) || id : id)
}

function modelProvider(models: ReadonlyMap<string, string>, id: string) {
  const slash = id.indexOf("/")
  return slash > 0 ? id.slice(0, slash) : models.get(id) || "models"
}

function optionGroups(label: string, options: PlainTextOption[]) {
  const groups = []
  for (let i = 0; i < options.length; i += selectOptionLimit) {
    const name = options.length <= selectOptionLimit ? label : `${label} (${i / selectOptionLimit + 1})`
    groups.push({ label: plainText(name), options: options.slice(i, i + selectOptionLimit) })
  }
  return groups
}

function modelGroups(models: ReadonlyMap<string, string>, ids: string[]) {
  const providers = new Map<string, PlainTextOption[]>()
  for (const id of ids) {
    const provider = modelProvider(models, id)
    if (!providers.has(provider)) providers.set(provider, [])
    providers.get(provider)!.push(modelOption(id))
  }
  return [...providers].flatMap(([provider, options]) => optionGroups(provider, options))
}

export function modelOptions(models: ReadonlyMap<string, string>, query: string) {
  const catalog = [...models.keys()].filter(selectable)
  // On open, show a mix of providers even if one provider fills the whole menu.
  if (!query.trim() && catalog.length > selectOptionLimit) {
    const counts = new Map<string, number>()
    const ranks = new Map<string, number>()
    for (const id of catalog) {
      const provider = modelProvider(models, id)
      const rank = counts.get(provider) ?? 0
      ranks.set(id, rank)
      counts.set(provider, rank + 1)
    }
    catalog.sort((a, b) => ranks.get(a)! - ranks.get(b)!)
  }
  const ids = matches(catalog, query, id => [id, id.slice(id.lastIndexOf("/") + 1), modelProvider(models, id), models.get(id) ?? ""])
  return ids.length ? { option_groups: modelGroups(models, ids) } : { options: [] }
}

export function profileListReply(
  threadTs: string,
  current: SessionProfile,
  profiles: Record<string, SessionProfile>,
  harnessName: (id: string) => string,
): WorkspaceReply {
  const names = Object.keys(profiles).sort((a, b) => a.localeCompare(b, "en"))
  const summary = `Now running ${profileLine("", current, harnessName)}.`
  const useSearch = names.length > messageBlockLimit - 4 // Status, picker actions, hint, and optional session-start notice.
  const lines = useSearch ? [] : names.map(name => profileLine(name, profiles[name], harnessName))
  const hint = names.length
    ? useSearch
      ? `Search your ${names.length} profiles, then tap Save to apply both settings on the next turn.`
      : "Choose a profile, then tap Save to apply both settings on the next turn."
    : "Save the current setup with `!profile save <name>`, then bring it back from this list."
  const text = [
    summary,
    ...lines.map(line => `• ${line}`),
    hint,
  ].join("\n")
  if (!names.length) {
    return { text, blocks: [
      nowRunning(current, harnessName),
      { type: "context", elements: [{ type: "mrkdwn", text: hint }] },
    ] }
  }
  const active = names.find(name =>
    profiles[name].harnessId === current.harnessId && profiles[name].modelId === current.modelId)
  const blocks = [
    nowRunning(current, harnessName),
    ...lines.map((line): ContextBlock => ({
      type: "context",
      elements: [
        { type: "mrkdwn", text: line },
      ],
    })),
    ...picker(profileActionBlock, threadTs, active ? option(active) : undefined, hint,
      useSearch ? undefined : { options: names.map(name => option(name)) }),
  ]
  return { text, blocks }
}

/** The agent control: a dropdown of agents; Save switches the thread to a linked session. */
export function agentPickerReply(
  text: string,
  threadTs: string,
  current: SessionProfile,
  harnesses: Agent[],
  harnessName: (id: string) => string,
): WorkspaceReply {
  if (!harnesses.length) return { text }
  const active = harnesses.find(agent => agent.id === current.harnessId)
  const hint = "Search for a harness, then tap Save to continue in a linked session."
  return { text, blocks: [
    nowRunning(current, harnessName),
    ...picker(pickAgentBlock, threadTs, active && option(active.id, active.name), hint, { options: agentOptions(harnesses, "").options }),
  ] }
}

export function effortLabel(effort: ReasoningEffort | typeof effortDefault) {
  return effort === "xhigh" ? "Extra high" : effort[0].toUpperCase() + effort.slice(1)
}

/** The effort control: the levels this session's model accepts; Save applies from the next turn. */
export function effortPickerReply(
  text: string,
  threadTs: string,
  current: ReasoningEffort | null,
  efforts: ReasoningEffort[],
): WorkspaceReply {
  const choices = [option(effortDefault, "Model default"), ...efforts.map(effort => option(effort, effortLabel(effort)))]
  const active = current && efforts.includes(current) ? option(current, effortLabel(current)) : option(effortDefault, "Model default")
  const hint = "Pick a reasoning effort, then tap Save to apply it from the next turn."
  return { text, blocks: [
    { type: "section", text: { type: "mrkdwn", text } },
    ...picker(pickEffortBlock, threadTs, active, hint, { options: choices }),
  ] }
}

/** The model control: the owner's catalog grouped by provider; Save applies from the next turn. */
export function modelPickerReply(
  text: string,
  threadTs: string,
  current: SessionProfile,
  models: ReadonlyMap<string, string>,
  harnessName: (id: string) => string,
): WorkspaceReply {
  const ids = [...models.keys()].filter(selectable)
  if (!ids.length) return { text }
  const active = selectable(current.modelId) && models.has(current.modelId) ? modelOption(current.modelId) : undefined
  const providerGroups = modelGroups(models, ids)
  const packed = providerGroups.length > selectOptionLimit
  const groups = packed ? optionGroups("Models", ids.map(id => option(id))) : providerGroups
  const hint = "Search by provider or model, then tap Save to switch on the next turn."
  const running = nowRunning(current, harnessName)
  if (groups.length <= selectOptionLimit) {
    const selected = packed && active ? option(current.modelId) : active
    const blocks = [running, ...picker(pickModelBlock, threadTs, selected, hint, {
      option_groups: groups, show_search_input: true,
    })]
    // Save echoes the blocks in a form-encoded payload. Leave room for Slack's envelope.
    const echoed = new URLSearchParams({ payload: JSON.stringify({ message: { blocks } }) }).toString()
    if (echoed.length <= slackInteractionBodyLimit - 128 * 1024) return { text, blocks }
  }
  return { text, blocks: [running, ...picker(pickModelBlock, threadTs, active, hint)] }
}

interface ClickBase {
  teamId: string
  userId: string
  channel: string
  threadTs: string
  responseUrl?: string
  deliveryKey: string
}

/** An approval or picker click; the value is absent when nothing is picked in the dropdown yet. */
export type SlackClick = ClickBase & (
  | { kind: "approval"; approvalId: string; approved: boolean }
  | { kind: "profile"; name?: string }
  | { kind: "agent"; harnessId?: string }
  | { kind: "model"; modelId?: string }
  | { kind: "effort"; effort?: ReasoningEffort | typeof effortDefault }
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

const pickers = {
  [profileActionBlock]: { kind: "profile", select: "pick_profile" },
  [pickAgentBlock]: { kind: "agent", select: "pick_agent" },
  [pickModelBlock]: { kind: "model", select: "pick_model" },
  [pickEffortBlock]: { kind: "effort", select: "pick_effort" },
} as const

function legacyPick(payload: Record<string, unknown>, action: Record<string, unknown>, kind: SlackClick["kind"]) {
  const id = action.action_id
  if (typeof id !== "string") return
  if (kind === "profile" && /^apply_profile_\d{1,2}$/.test(id)) return action.value
  if (kind === "agent" && /^pick_agent_\d{1,2}$/.test(id)) return action.value
  if (kind !== "model" || id !== "pick_model") return

  // Both generations emit pick_model. Only the original standalone select
  // applies immediately. If Slack omitted the message, wait for Save.
  const blocks = isRecord(payload.message) ? payload.message.blocks : undefined
  if (!Array.isArray(blocks)) return
  const source = blocks.find(block => isRecord(block) && block.block_id === action.block_id)
  if (!Array.isArray(source?.elements) || source.elements.length !== 1) return
  const [select] = source.elements
  if (isRecord(select) && select.type === "static_select" && select.action_id === id
    && isRecord(action.selected_option)) return action.selected_option.value
}

function actionContext(payload: Record<string, unknown>, blockId: unknown) {
  const teamId = isRecord(payload.team) ? payload.team.id : undefined
  const userId = isRecord(payload.user) ? payload.user.id : undefined
  const channel = isRecord(payload.channel) ? payload.channel.id
    : payload.type === "block_suggestion" && isRecord(payload.container) ? payload.container.channel_id : undefined
  if (typeof teamId !== "string" || !/^[A-Z0-9]{1,24}$/.test(teamId)
    || typeof userId !== "string" || !/^[A-Z0-9]{1,24}$/.test(userId)
    || typeof channel !== "string" || !/^[CGD][A-Z0-9]{1,24}$/.test(channel)) return
  const [block, threadTs, extra] = typeof blockId === "string" ? blockId.split(":") : []
  if (extra !== undefined || !slackTs.test(threadTs ?? "")) return
  const control = block === profileActionBlock || block === pickAgentBlock || block === pickModelBlock || block === pickEffortBlock
    ? pickers[block]
    : undefined
  return { teamId, userId, channel, threadTs, block, control }
}

export function parseSlackSuggestion(payload: Record<string, unknown>) {
  if (payload.type !== "block_suggestion" || typeof payload.value !== "string") return
  const context = actionContext(payload, payload.block_id)
  if (!context?.control || payload.action_id !== context.control.select) return
  const { teamId, userId, channel, threadTs, control } = context
  return { teamId, userId, channel, threadTs, control, query: payload.value }
}

function slackResponseUrl(value: unknown) {
  try {
    const url = new URL(typeof value === "string" ? value : "")
    if (url.protocol === "https:" && url.hostname === "hooks.slack.com") return url.toString()
  } catch {
    // A malformed response URL only disables the confirmation message.
  }
}

/** A press on the sign-in prompt's button. Slack opens the link itself and says where the prompt can be rewritten. */
export function parseSlackSignInClick(payload: unknown) {
  if (!isRecord(payload) || payload.type !== "block_actions" || !Array.isArray(payload.actions)) return
  const blockId: unknown = isRecord(payload.actions[0]) ? payload.actions[0].block_id : undefined
  const [block, nonce] = typeof blockId === "string" ? blockId.split(":") : []
  const teamId = isRecord(payload.team) ? payload.team.id : undefined
  const userId = isRecord(payload.user) ? payload.user.id : undefined
  const responseUrl = slackResponseUrl(payload.response_url)
  if (block !== signInBlock || !nonce || typeof teamId !== "string" || typeof userId !== "string" || !responseUrl) return
  return { teamId, userId, nonce, responseUrl }
}

/** Reads a signed approval, Save tap or legacy one-tap control. */
export function parseSlackClick(payload: unknown): SlackClick | undefined {
  if (!isRecord(payload) || payload.type !== "block_actions") return
  const action = Array.isArray(payload.actions) && payload.actions.length === 1 && isRecord(payload.actions[0])
    ? payload.actions[0]
    : undefined
  if (!action) return
  const context = actionContext(payload, action.block_id)
  if (!context) return
  const { teamId, userId, channel, threadTs } = context
  if (typeof action.action_ts !== "string" || !slackTs.test(action.action_ts)) return
  const responseUrl = slackResponseUrl(payload.response_url)
  const base: ClickBase = {
    teamId, userId, channel, threadTs, responseUrl,
    deliveryKey: `slack:interactive:${channel}:${userId}:${action.action_ts}`,
  }
  if (context.block === "moyai_approval") {
    if (action.type !== "button" || typeof action.value !== "string" || !/^[\w-]{1,128}$/.test(action.value)) return
    if (action.action_id !== "approve_once" && action.action_id !== "deny") return
    return { ...base, kind: "approval", approvalId: action.value, approved: action.action_id === "approve_once" }
  }
  const { control } = context
  if (!control) return
  let picked: string | undefined
  if (action.action_id === "save") {
    const values = isRecord(payload.state) && isRecord(payload.state.values) ? payload.state.values : undefined
    const rawBlockState = values?.[action.block_id as string]
    const rawElement = isRecord(rawBlockState) ? rawBlockState[control.select] : undefined
    const selection = isRecord(rawElement) ? rawElement.selected_option : undefined
    if (isRecord(selection) && typeof selection.value === "string") picked = selection.value
  } else {
    const value = legacyPick(payload, action, control.kind)
    if (typeof value !== "string") return
    picked = value
  }
  if (control.kind === "profile") {
    if (picked === undefined) return { ...base, kind: "profile" }
    const name = picked.toLowerCase()
    return profileNamePattern.test(name) ? { ...base, kind: "profile", name } : undefined
  }
  if (control.kind === "agent") {
    if (picked === undefined) return { ...base, kind: "agent" }
    return profileHarnessPattern.test(picked) ? { ...base, kind: "agent", harnessId: picked } : undefined
  }
  if (control.kind === "effort") {
    if (picked === undefined) return { ...base, kind: "effort" }
    if (picked === effortDefault) return { ...base, kind: "effort", effort: effortDefault }
    const effort = ReasoningEffortSchema.safeParse(picked)
    return effort.success ? { ...base, kind: "effort", effort: effort.data } : undefined
  }
  if (picked === undefined) return { ...base, kind: "model" }
  return profileModelPattern.test(picked) ? { ...base, kind: "model", modelId: picked } : undefined
}
