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
const harnessIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const modelIdPattern = /^[^\s<>`]{1,512}$/
const slackTs = /^\d+\.\d+$/
// Slack caps select menus at 100 options and option values at 150 characters.
const selectOptionLimit = 100
const selectValueMax = 150
const selectTextMax = 75

// Tiles bundled with the web app; Slack fetches them from the public URL.
const harnessLogoFiles = new Set(["claude-code", "codex", "hermes", "custom"])

/** Resolves a harness id to its logo tile URL; unknown harnesses get the generic terminal mark. */
export function harnessLogoUrl(baseUrl: string, harnessId: string) {
  const file = harnessLogoFiles.has(harnessId) ? harnessId : "custom"
  return `${baseUrl}/harness-logos/${file}.png`
}

export type HarnessLogo = (harnessId: string) => string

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

interface SelectOption {
  text: { type: "plain_text"; text: string }
  value: string
}

function plainText(text: string) {
  return { type: "plain_text" as const, text: text.length > selectTextMax ? `…${text.slice(-selectTextMax + 1)}` : text }
}

function logoElement(logo: HarnessLogo, harnessId: string, harnessName: (id: string) => string) {
  return { type: "image", image_url: logo(harnessId), alt_text: harnessName(harnessId) }
}

function nowRunning(current: SessionProfile, harnessName: (id: string) => string, logo: HarnessLogo) {
  return {
    type: "section",
    text: { type: "mrkdwn", text: `Now running *${harnessName(current.harnessId)}* · \`${current.modelId}\`` },
    accessory: logoElement(logo, current.harnessId, harnessName),
  }
}

const saveButton = {
  type: "button",
  action_id: "save",
  style: "primary",
  text: { type: "plain_text", text: "Save" },
}

function picker(blockId: string, select: Record<string, unknown>, hint: string): unknown[] {
  return [
    { type: "actions", block_id: blockId, elements: [select, saveButton] },
    { type: "context", elements: [{ type: "mrkdwn", text: hint }] },
  ]
}

export function profileListReply(
  threadTs: string,
  current: SessionProfile,
  profiles: Record<string, SessionProfile>,
  harnessName: (id: string) => string,
  logo: HarnessLogo,
): WorkspaceReply {
  const names = Object.keys(profiles).sort((a, b) => a.localeCompare(b, "en"))
  const summary = `Now running ${profileLine("", current, harnessName)}.`
  const hint = names.length
    ? "Pick a profile, then tap Save — it sets the agent and the model from the next turn."
    : "Save the current setup with `/profile save <name>`, then bring it back from this list."
  const text = [
    summary,
    ...names.map(name => `• ${profileLine(name, profiles[name], harnessName)}`),
    hint,
  ].join("\n")
  if (!names.length) {
    return { text, blocks: [
      nowRunning(current, harnessName, logo),
      { type: "context", elements: [{ type: "mrkdwn", text: hint }] },
    ] }
  }
  const options = names.map(name => ({ text: plainText(name), value: name }))
  const active = names.findIndex(name =>
    profiles[name].harnessId === current.harnessId && profiles[name].modelId === current.modelId)
  const select = {
    type: "static_select",
    action_id: "pick_profile",
    placeholder: { type: "plain_text", text: "Pick a profile…" },
    options,
    ...(active >= 0 ? { initial_option: options[active] } : {}),
  }
  const blocks = [
    nowRunning(current, harnessName, logo),
    ...names.map(name => ({
      type: "context",
      elements: [
        logoElement(logo, profiles[name].harnessId, harnessName),
        { type: "mrkdwn", text: profileLine(name, profiles[name], harnessName) },
      ],
    })),
    ...picker(`${profileActionBlock}:${threadTs}`, select, hint),
  ]
  return { text, blocks }
}

/** The agent control: a dropdown of agents; Save switches the thread to a linked session. */
export function agentPickerReply(
  text: string,
  threadTs: string,
  current: SessionProfile,
  harnesses: Array<{ id: string; name: string }>,
  harnessName: (id: string) => string,
  logo: HarnessLogo,
): WorkspaceReply {
  const options = harnesses.slice(0, selectOptionLimit).map(harness => ({ text: plainText(harness.name), value: harness.id }))
  const active = options.find(option => option.value === current.harnessId)
  const select = {
    type: "static_select",
    action_id: "pick_agent",
    placeholder: { type: "plain_text", text: "Pick an agent…" },
    options,
    ...(active ? { initial_option: active } : {}),
  }
  const hint = "Pick an agent, then tap Save — the thread continues in a linked session."
  return { text, blocks: [
    nowRunning(current, harnessName, logo),
    ...picker(`${pickAgentBlock}:${threadTs}`, select, hint),
  ] }
}

/** The model control: the owner's catalog grouped by provider; Save applies from the next turn. */
export function modelPickerReply(
  text: string,
  threadTs: string,
  current: SessionProfile,
  models: string[],
  harnessName: (id: string) => string,
  logo: HarnessLogo,
): WorkspaceReply {
  const groups = new Map<string, SelectOption[]>()
  let active: SelectOption | undefined
  for (const id of models.filter(id => id.length <= selectValueMax).slice(0, selectOptionLimit)) {
    const slash = id.indexOf("/")
    const provider = slash > 0 ? id.slice(0, slash) : "models"
    const option = { text: plainText(slash > 0 ? id.slice(slash + 1) : id), value: id }
    if (id === current.modelId) active = option
    groups.set(provider, [...groups.get(provider) ?? [], option])
  }
  if (!groups.size) return { text }
  const select = {
    type: "static_select",
    action_id: "pick_model",
    placeholder: { type: "plain_text", text: "Pick a model…" },
    option_groups: [...groups].map(([provider, options]) => ({ label: plainText(provider), options })),
    ...(active ? { initial_option: active } : {}),
  }
  const hint = "Pick a model, then tap Save — it applies from the next turn."
  return { text, blocks: [
    nowRunning(current, harnessName, logo),
    ...picker(`${pickModelBlock}:${threadTs}`, select, hint),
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

/** Reads a signed Save tap or a one-tap control posted before Save was introduced. */
export function parseSlackClick(payload: unknown): SlackClick | undefined {
  if (!isRecord(payload) || payload.type !== "block_actions") return
  const teamId = isRecord(payload.team) ? payload.team.id : undefined
  const userId = isRecord(payload.user) ? payload.user.id : undefined
  const channel = isRecord(payload.channel) ? payload.channel.id : undefined
  const action = Array.isArray(payload.actions) && payload.actions.length === 1 && isRecord(payload.actions[0])
    ? payload.actions[0]
    : undefined
  if (typeof teamId !== "string" || !/^[A-Z0-9]{1,24}$/.test(teamId)
    || typeof userId !== "string" || !/^[A-Z0-9]{1,24}$/.test(userId)
    || typeof channel !== "string" || !/^[CGD][A-Z0-9]{1,24}$/.test(channel) || !action) return
  const [block, threadTs, extra] = typeof action.block_id === "string" ? action.block_id.split(":") : []
  if (extra !== undefined || !slackTs.test(threadTs ?? "")) return
  const control = block === profileActionBlock || block === pickAgentBlock || block === pickModelBlock
    ? pickers[block]
    : undefined
  if (!control) return
  if (typeof action.action_ts !== "string" || !slackTs.test(action.action_ts)) return
  let responseUrl: string | undefined
  if (typeof payload.response_url === "string") {
    try {
      const url = new URL(payload.response_url)
      if (url.protocol === "https:" && url.hostname === "hooks.slack.com") responseUrl = url.toString()
    } catch {
      // A malformed response URL only disables the confirmation message.
    }
  }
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
