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
const profileActionId = /^apply_profile_\d{1,2}$/
const slackTs = /^\d+\.\d+$/

const harnessEmojis: Record<string, string> = {
  "claude-code": "🧠",
  codex: "🌀",
  hermes: "🪽",
  custom: "🧩",
}

export function harnessEmoji(harnessId: string) {
  return harnessEmojis[harnessId] ?? "🤖"
}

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
  return `${harnessEmoji(profile.harnessId)} ${harnessName(profile.harnessId)} · \`${profile.modelId}\`` +
    (name ? ` (\`${name}\`)` : "")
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
    ? "One tap sets both the agent and the model from the next turn."
    : "Save the current setup with `@Moyai /profile save <name>`, then switch back to it with one tap."
  const text = [
    summary,
    ...names.map(name => `• ${profileLine(name, profiles[name], harnessName)}`),
    hint,
  ].join("\n")
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: summary } }]
  if (names.length) {
    blocks.push({
      type: "actions",
      block_id: `${profileActionBlock}:${threadTs}`,
      elements: names.map((name, index) => ({
        type: "button",
        action_id: `apply_profile_${index}`,
        value: name,
        text: { type: "plain_text", text: `${harnessEmoji(profiles[name].harnessId)} ${name}`, emoji: true },
        ...(profiles[name].harnessId === current.harnessId && profiles[name].modelId === current.modelId
          ? { style: "primary" }
          : {}),
      })),
    })
  }
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: hint }] })
  return { text, blocks }
}

export interface ProfileClick {
  teamId: string
  userId: string
  channel: string
  threadTs: string
  name: string
  responseUrl?: string
  deliveryKey: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * Accepts only a signed block_actions click on a profile button this server
 * rendered. Everything else, including other Slack interactions, is ignored.
 */
export function parseProfileClick(payload: unknown): ProfileClick | undefined {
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
  if (block !== profileActionBlock || extra !== undefined || !slackTs.test(threadTs ?? "")) return
  if (typeof action.action_id !== "string" || !profileActionId.test(action.action_id)) return
  if (typeof action.action_ts !== "string" || !slackTs.test(action.action_ts)) return
  const name = typeof action.value === "string" ? action.value.toLowerCase() : ""
  if (!profileNamePattern.test(name)) return
  let responseUrl: string | undefined
  if (typeof payload.response_url === "string") {
    try {
      const url = new URL(payload.response_url)
      if (url.protocol === "https:" && url.hostname === "hooks.slack.com") responseUrl = url.toString()
    } catch {
      // A malformed response URL only disables the confirmation message.
    }
  }
  return {
    teamId, userId, channel, threadTs, name, responseUrl,
    deliveryKey: `slack:interactive:${channel}:${userId}:${action.action_ts}`,
  }
}
