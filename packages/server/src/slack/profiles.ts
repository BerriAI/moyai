import type { Button, ContextBlock, ExternalSelect, KnownBlock, PlainTextOption, SectionBlock } from "@slack/web-api"
import type { Store } from "../db/store.js"
import type { SecretBox, WorkspaceReply } from "../workspace/messages.js"

/** A saved harness × model pair the owner can re-apply in one command or tap. */
export interface SessionProfile {
  harnessId: string
  modelId: string
}

export const profileLimit = 10
export const profileNamePattern = /^[a-z0-9][a-z0-9_-]{0,23}$/
export const profileActionBlock = "moyai_profile"
export const pickAgentBlock = "moyai_pick"
export const pickModelBlock = "moyai_pick_model"
export const signInActionBlock = "moyai_sign_in"
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const harnessIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const modelIdPattern = /^[^\s<>`]{1,512}$/
const slackTs = /^\d+\.\d+$/
// Slack caps each suggestion response at 100 options and option values at 150 characters.
const selectOptionLimit = 100
const selectValueMax = 150
const selectTextMax = 75

function profilesKey(installation: string, userId: string) {
  return `slack:profiles:${installation}:${userId}`
}

// Profiles belong to the linked Moyai account, not the Slack sender, so they
// follow the owner across threads and survive a Slack profile relink.
export class SlackProfiles {
  constructor(private readonly store: Store, private readonly box: SecretBox) {}

  async all(installation: string, userId: string): Promise<Record<string, SessionProfile>> {
    const key = profilesKey(installation, userId)
    return this.box.open<Record<string, SessionProfile>>(key, await this.store.getGatewayGrant(key)) ?? {}
  }

  async get(installation: string, userId: string, name: string): Promise<SessionProfile | undefined> {
    const profiles = await this.all(installation, userId)
    return Object.hasOwn(profiles, name) ? profiles[name] : undefined
  }

  /** Returns a refusal message when the profile cannot be saved. */
  async save(installation: string, userId: string, name: string, profile: SessionProfile): Promise<string | undefined> {
    const key = profilesKey(installation, userId)
    let refusal: string | undefined
    await this.store.updateGatewayGrant(key, async raw => {
      const profiles = this.box.open<Record<string, SessionProfile>>(key, raw) ?? {}
      if (!Object.hasOwn(profiles, name) && Object.keys(profiles).length >= profileLimit) {
        refusal = `You already have ${profileLimit} profiles. Delete one first with \`/profile delete <name>\`.`
        return raw
      }
      profiles[name] = profile
      return this.box.seal(key, profiles)
    })
    return refusal
  }

  async remove(installation: string, userId: string, name: string): Promise<boolean> {
    const key = profilesKey(installation, userId)
    let removed = false
    await this.store.updateGatewayGrant(key, async raw => {
      const profiles = this.box.open<Record<string, SessionProfile>>(key, raw)
      if (!profiles || !Object.hasOwn(profiles, name)) return raw
      delete profiles[name]
      removed = true
      return Object.keys(profiles).length ? this.box.seal(key, profiles) : null
    })
    return removed
  }
}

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

function picker(block: keyof typeof pickers, threadTs: string, active: PlainTextOption | undefined, hint: string): KnownBlock[] {
  const { select, kind } = pickers[block]
  const menu: ExternalSelect = {
    type: "external_select",
    action_id: select,
    min_query_length: 0,
    placeholder: plainText(`Search ${kind}s…`),
    ...(active && { initial_option: active }),
  }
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
  return id.length <= selectValueMax && modelIdPattern.test(id)
}

function modelOption(id: string) {
  const slash = id.indexOf("/")
  return option(id, slash > 0 ? id.slice(slash + 1) || id : id)
}

export function modelOptions(models: ReadonlyMap<string, string>, query: string) {
  const catalog = [...models.keys()].filter(selectable)
  function providerOf(id: string) {
    const slash = id.indexOf("/")
    return slash > 0 ? id.slice(0, slash) : models.get(id) || "models"
  }
  // On open, show a mix of providers even if one provider fills the whole menu.
  if (!query.trim() && catalog.length > selectOptionLimit) {
    const counts = new Map<string, number>()
    const ranks = new Map<string, number>()
    for (const id of catalog) {
      const provider = providerOf(id)
      const rank = counts.get(provider) ?? 0
      ranks.set(id, rank)
      counts.set(provider, rank + 1)
    }
    catalog.sort((a, b) => ranks.get(a)! - ranks.get(b)!)
  }
  const ids = matches(catalog, query, id => [id, id.slice(id.lastIndexOf("/") + 1), providerOf(id), models.get(id) ?? ""])
  const groups = new Map<string, PlainTextOption[]>()
  for (const id of ids) {
    const provider = providerOf(id)
    if (!groups.has(provider)) groups.set(provider, [])
    groups.get(provider)!.push(modelOption(id))
  }
  if (!groups.size) return { options: [] }
  return { option_groups: [...groups].map(([provider, options]) => ({ label: plainText(provider), options })) }
}

export function profileListReply(
  threadTs: string,
  current: SessionProfile,
  profiles: Record<string, SessionProfile>,
  harnessName: (id: string) => string,
): WorkspaceReply {
  const names = Object.keys(profiles).sort((a, b) => a.localeCompare(b, "en"))
  const summary = `Now running ${profileLine("", current, harnessName)}.`
  const hint = names.length
    ? "Search by profile, agent or model. Tap Save to apply both settings on the next turn."
    : "Save the current setup with `/profile save <name>`, then bring it back from this list."
  const text = [
    summary,
    ...names.map(name => `• ${profileLine(name, profiles[name], harnessName)}`),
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
    ...names.map((name): ContextBlock => ({
      type: "context",
      elements: [
        { type: "mrkdwn", text: profileLine(name, profiles[name], harnessName) },
      ],
    })),
    ...picker(profileActionBlock, threadTs, active ? option(active) : undefined, hint),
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
  const active = harnesses.find(agent => agent.id === current.harnessId)
  const hint = "Search for an agent, then tap Save to continue in a linked session."
  return { text, blocks: [
    nowRunning(current, harnessName),
    ...picker(pickAgentBlock, threadTs, active && option(active.id, active.name), hint),
  ] }
}

/** The model control: the owner's catalog grouped by provider; Save applies from the next turn. */
export function modelPickerReply(
  text: string,
  threadTs: string,
  current: SessionProfile,
  models: string[],
  harnessName: (id: string) => string,
): WorkspaceReply {
  if (!models.some(selectable)) return { text }
  const active = selectable(current.modelId) && models.includes(current.modelId) ? modelOption(current.modelId) : undefined
  const hint = "Search by provider or model, then tap Save to switch on the next turn."
  return { text, blocks: [
    nowRunning(current, harnessName),
    ...picker(pickModelBlock, threadTs, active, hint),
  ] }
}

interface ClickBase {
  teamId: string
  userId: string
  channel: string
  threadTs: string
  responseUrl?: string
  deliveryKey: string
}

/** A picker click; the value is absent when nothing is picked in the dropdown yet. */
export type SlackClick = ClickBase & (
  | { kind: "profile"; name?: string }
  | { kind: "agent"; harnessId?: string }
  | { kind: "model"; modelId?: string }
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

const pickers = {
  [profileActionBlock]: { kind: "profile", select: "pick_profile" },
  [pickAgentBlock]: { kind: "agent", select: "pick_agent" },
  [pickModelBlock]: { kind: "model", select: "pick_model" },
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

function pickerContext(payload: Record<string, unknown>, blockId: unknown) {
  const teamId = isRecord(payload.team) ? payload.team.id : undefined
  const userId = isRecord(payload.user) ? payload.user.id : undefined
  const channel = isRecord(payload.channel) ? payload.channel.id
    : payload.type === "block_suggestion" && isRecord(payload.container) ? payload.container.channel_id : undefined
  if (typeof teamId !== "string" || !/^[A-Z0-9]{1,24}$/.test(teamId)
    || typeof userId !== "string" || !/^[A-Z0-9]{1,24}$/.test(userId)
    || typeof channel !== "string" || !/^[CGD][A-Z0-9]{1,24}$/.test(channel)) return
  const [block, threadTs, extra] = typeof blockId === "string" ? blockId.split(":") : []
  if (extra !== undefined || !slackTs.test(threadTs ?? "")) return
  const control = block === profileActionBlock || block === pickAgentBlock || block === pickModelBlock
    ? pickers[block]
    : undefined
  if (!control) return
  return { teamId, userId, channel, threadTs, control }
}

export function parseSlackSuggestion(payload: Record<string, unknown>) {
  if (payload.type !== "block_suggestion" || typeof payload.value !== "string") return
  const context = pickerContext(payload, payload.block_id)
  if (!context || payload.action_id !== context.control.select) return
  return { ...context, query: payload.value }
}

export interface SlackSignInClick {
  teamId: string
  userId: string
  nonce: string
  responseUrl: string
}

function validSlackResponseUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return
  try {
    const url = new URL(value)
    if (url.protocol === "https:" && url.hostname === "hooks.slack.com") return url.toString()
  } catch {
    // A malformed response URL only disables the confirmation message.
  }
}

export function parseSlackSignInClick(payload: unknown): SlackSignInClick | undefined {
  if (!isRecord(payload) || payload.type !== "block_actions") return
  const action = Array.isArray(payload.actions) && payload.actions.length === 1 && isRecord(payload.actions[0])
    ? payload.actions[0]
    : undefined
  if (!action || action.action_id !== "sign_in" || typeof action.block_id !== "string") return
  const [block, nonce, extra] = action.block_id.split(":")
  if (block !== signInActionBlock || extra !== undefined || !uuidPattern.test(nonce ?? "")) return
  const teamId = isRecord(payload.team) ? payload.team.id : undefined
  const userId = isRecord(payload.user) ? payload.user.id : undefined
  if (typeof teamId !== "string" || !/^[A-Z0-9]{1,24}$/.test(teamId)
    || typeof userId !== "string" || !/^[A-Z0-9]{1,24}$/.test(userId)) return
  const responseUrl = validSlackResponseUrl(payload.response_url)
  if (!responseUrl) return
  return { teamId, userId, nonce, responseUrl }
}

/** Reads a signed Save tap or a one-tap control posted before Save was introduced. */
export function parseSlackClick(payload: unknown): SlackClick | undefined {
  if (!isRecord(payload) || payload.type !== "block_actions") return
  const action = Array.isArray(payload.actions) && payload.actions.length === 1 && isRecord(payload.actions[0])
    ? payload.actions[0]
    : undefined
  if (!action) return
  const context = pickerContext(payload, action.block_id)
  if (!context) return
  const { teamId, userId, channel, threadTs, control } = context
  if (typeof action.action_ts !== "string" || !slackTs.test(action.action_ts)) return
  const responseUrl = validSlackResponseUrl(payload.response_url)
  const base: ClickBase = {
    teamId, userId, channel, threadTs, responseUrl,
    deliveryKey: `slack:interactive:${channel}:${userId}:${action.action_ts}`,
  }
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
    return harnessIdPattern.test(picked) ? { ...base, kind: "agent", harnessId: picked } : undefined
  }
  if (picked === undefined) return { ...base, kind: "model" }
  return modelIdPattern.test(picked) ? { ...base, kind: "model", modelId: picked } : undefined
}
