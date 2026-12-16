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
const profileActionId = /^apply_profile_\d{1,2}$/
const pickAgentActionId = /^pick_agent_\d{1,2}$/
const harnessIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const modelIdPattern = /^[^\s<>`]{1,512}$/
const slackTs = /^\d+\.\d+$/
// Slack caps select menus at 100 options and option values at 150 characters.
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

  /** Returns a refusal message when the profile cannot be saved. */
  async save(installation: string, userId: string, name: string, profile: SessionProfile): Promise<string | undefined> {
    const key = profilesKey(installation, userId)
    let refusal: string | undefined
    await this.store.updateGatewayGrant(key, async raw => {
      const profiles = this.box.open<Record<string, SessionProfile>>(key, raw) ?? {}
      if (!(name in profiles) && Object.keys(profiles).length >= profileLimit) {
        refusal = `You already have ${profileLimit} profiles. Delete one first with \`@Moyai /profile delete <name>\`.`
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
      if (!profiles?.[name]) return raw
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

function saveButton(actionId: string, primary = true) {
  return {
    type: "button",
    action_id: actionId,
    text: { type: "plain_text", text: "Save" },
    ...(primary ? { style: "primary" } : {}),
  }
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
    ? "One tap sets both the agent and the model from the next turn. Save stores the current setup."
    : "Save stores the current setup as a profile; pick a name with `@Moyai /profile save <name>`."
  const text = [
    summary,
    ...names.map(name => `• ${profileLine(name, profiles[name], harnessName)}`),
    hint,
  ].join("\n")
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: summary } }]
  if (names.length) {
    blocks.push({
      type: "section",
      fields: names.map(name => ({ type: "mrkdwn", text: profileLine(name, profiles[name], harnessName) })),
    })
  }
  blocks.push({
    type: "actions",
    block_id: `${profileActionBlock}:${threadTs}`,
    elements: [
      ...names.map((name, index) => ({
        type: "button",
        action_id: `apply_profile_${index}`,
        value: name,
        text: { type: "plain_text", text: name },
        ...(profiles[name].harnessId === current.harnessId && profiles[name].modelId === current.modelId
          ? { style: "primary" }
          : {}),
      })),
      saveButton("save_profile", false),
    ],
  })
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: hint }] })
  return { text, blocks }
}

/** The agent control: a dropdown plus Save; saving moves the thread to a linked session. */
export function agentPickerReply(
  text: string,
  threadTs: string,
  current: SessionProfile,
  harnesses: Array<{ id: string; name: string }>,
  harnessName: (id: string) => string,
): WorkspaceReply {
  const options = harnesses.slice(0, selectOptionLimit).map(harness => ({
    text: { type: "plain_text", text: trimLabel(harness.name) },
    value: harness.id,
  }))
  const active = options.find(option => option.value === current.harnessId)
  const blocks: unknown[] = [
    { type: "section", text: { type: "mrkdwn", text: `Now running ${profileLine("", current, harnessName)}.` } },
    {
      type: "actions",
      block_id: `${pickAgentBlock}:${threadTs}`,
      elements: [
        {
          type: "static_select",
          action_id: "pick_agent",
          placeholder: { type: "plain_text", text: "Pick an agent…" },
          options,
          ...(active ? { initial_option: active } : {}),
        },
        saveButton("save_agent"),
      ],
    },
    { type: "context", elements: [{ type: "mrkdwn", text: "Pick an agent and Save — the thread continues in a linked session." }] },
  ]
  return { text, blocks }
}

function trimLabel(label: string) {
  return label.length > selectTextMax ? `…${label.slice(1 - selectTextMax)}` : label
}

/** The model control: the owner's catalog grouped by provider plus Save; saving applies from the next turn. */
export function modelPickerReply(
  text: string,
  threadTs: string,
  current: SessionProfile,
  models: string[],
  harnessName: (id: string) => string,
): WorkspaceReply {
  const ids = models.filter(id => id.length <= selectValueMax).slice(0, selectOptionLimit)
  if (!ids.length) return { text }
  const groups = new Map<string, Array<{ text: unknown; value: string }>>()
  const options = ids.map(id => {
    const slash = id.indexOf("/")
    const provider = slash > 0 ? id.slice(0, slash) : "models"
    const option = { text: { type: "plain_text", text: trimLabel(slash > 0 ? id.slice(slash + 1) : id) }, value: id }
    const group = groups.get(provider)
    if (group) group.push(option)
    else groups.set(provider, [option])
    return option
  })
  const active = options.find(option => option.value === current.modelId)
  const blocks: unknown[] = [
    { type: "section", text: { type: "mrkdwn", text: `Now running ${profileLine("", current, harnessName)}.` } },
    {
      type: "actions",
      block_id: `${pickModelBlock}:${threadTs}`,
      elements: [
        {
          type: "static_select",
          action_id: "pick_model",
          placeholder: { type: "plain_text", text: "Pick a model…" },
          option_groups: [...groups].map(([provider, grouped]) => ({
            label: { type: "plain_text", text: trimLabel(provider) },
            options: grouped,
          })),
          ...(active ? { initial_option: active } : {}),
        },
        saveButton("save_model"),
      ],
    },
    { type: "context", elements: [{ type: "mrkdwn", text: "Pick a model and Save. It applies from the next turn." }] },
  ]
  return { text, blocks }
}

interface ClickBase {
  teamId: string
  userId: string
  channel: string
  threadTs: string
  responseUrl?: string
  deliveryKey: string
}

export type SlackClick = ClickBase & (
  | { kind: "profile"; name: string }
  | { kind: "agent"; harnessId: string }
  | { kind: "model"; modelId: string }
  | { kind: "save" }
  | { kind: "incomplete"; control: "agent" | "model" }
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Reads the dropdown selection a Save button submits in the interaction's view state. */
function selectedValue(payload: Record<string, unknown>, blockId: string, actionId: string): string | undefined {
  const state = isRecord(payload.state) && isRecord(payload.state.values) ? payload.state.values : undefined
  const block = state && isRecord(state[blockId]) ? state[blockId] as Record<string, unknown> : undefined
  const element = block && isRecord(block[actionId]) ? block[actionId] : undefined
  const option = element && isRecord(element.selected_option) ? element.selected_option : undefined
  const value = option?.value
  return typeof value === "string" ? value : undefined
}

/**
 * Accepts only a signed block_actions click on a button or select this server
 * rendered. Everything else, including other Slack interactions, is ignored.
 */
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
  const blockId = typeof action.block_id === "string" ? action.block_id : ""
  const [block, threadTs, extra] = blockId.split(":")
  if (extra !== undefined || !slackTs.test(threadTs ?? "")) return
  if (typeof action.action_id !== "string") return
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
  if (block === profileActionBlock) {
    if (action.action_id === "save_profile") return { ...base, kind: "save" }
    if (!profileActionId.test(action.action_id)) return
    const name = typeof action.value === "string" ? action.value.toLowerCase() : ""
    if (profileNamePattern.test(name)) return { ...base, kind: "profile", name }
    return
  }
  if (block === pickAgentBlock) {
    // Buttons from messages predating the dropdown still carry the agent id.
    const harnessId = action.action_id === "save_agent"
      ? selectedValue(payload, blockId, "pick_agent") ?? ""
      : pickAgentActionId.test(action.action_id) && typeof action.value === "string" ? action.value : undefined
    if (harnessId === undefined) return
    if (harnessIdPattern.test(harnessId)) return { ...base, kind: "agent", harnessId }
    if (action.action_id === "save_agent" && !harnessId) return { ...base, kind: "incomplete", control: "agent" }
    return
  }
  if (block === pickModelBlock && action.action_id === "save_model") {
    const modelId = selectedValue(payload, blockId, "pick_model") ?? ""
    if (modelIdPattern.test(modelId)) return { ...base, kind: "model", modelId }
    if (!modelId) return { ...base, kind: "incomplete", control: "model" }
  }
  // Selecting in a dropdown only stages the pick; Save submits it.
  return
}
