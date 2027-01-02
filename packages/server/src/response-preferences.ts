import { z } from "zod"
import { KnowledgeSkips, type KnowledgeSkip } from "@moyai/shared"
import { findDirectoryUser } from "./auth/accounts.js"
import type { Store } from "./db/store.js"

export const ORGANIZATION_INSTRUCTIONS_KEY = "organization_instructions"
export const RESPONSE_PREFERENCE_MAX = 4000

export const ResponsePreferenceText = z.string().max(RESPONSE_PREFERENCE_MAX)

const Saved = z.object({ text: z.string().trim().min(1).max(RESPONSE_PREFERENCE_MAX) })

async function personalKey(store: Store, id: string, setting = "response_preference") {
  return `${setting}:${(await findDirectoryUser(store, id))?.id ?? id}`
}

async function read(store: Store, key: string) {
  return Saved.safeParse((await store.getSetting(key))?.value).data?.text ?? null
}

async function write(store: Store, key: string, text: string | null) {
  const saved = text?.trim() || null
  await store.putSetting(key, saved ? { text: saved } : null)
  return saved
}

export const readOrganizationInstructions = (store: Store) => read(store, ORGANIZATION_INSTRUCTIONS_KEY)
export const writeOrganizationInstructions = (store: Store, text: string | null) => write(store, ORGANIZATION_INSTRUCTIONS_KEY, text)

const teamKey = (teamId: string) => `team_instructions:${teamId}`
export const readTeamInstructions = (store: Store, teamId: string) => read(store, teamKey(teamId))
export const writeTeamInstructions = (store: Store, teamId: string, text: string | null) => write(store, teamKey(teamId), text)

export async function readResponsePreference(store: Store, id: string) {
  return read(store, await personalKey(store, id))
}

export async function writeResponsePreference(store: Store, id: string, text: string | null) {
  const key = await personalKey(store, id)
  // The same lock as setStandingPreference, so a save from Settings is never undone by a line the agent adds at that moment.
  return store.withSettingLock(key, locked => write(locked, key, text))
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

/**
 * Adds one line to the person's standing preferences, or takes it out, leaving the rest as they wrote it.
 * `full` means the line would not fit, and `changed` is false when it was already there or already gone.
 */
export async function setStandingPreference(store: Store, id: string, content: string, on: boolean) {
  const key = await personalKey(store, id)
  const line = oneLine(content)
  return store.withSettingLock(key, async locked => {
    const lines = (await read(locked, key) ?? "").split("\n")
    // Spacing is compared loosely, so a line typed in Settings with a double space can still be found and turned off.
    const kept = lines.filter(existing => oneLine(existing) !== line)
    if (on === (kept.length !== lines.length)) return { changed: false as const }
    const text = (on ? [...lines, line] : kept).join("\n").trim()
    if (text.length > RESPONSE_PREFERENCE_MAX) return { full: true as const }
    await write(locked, key, text)
    return { changed: true as const }
  })
}

/** The shared knowledge this person keeps out of the turns they send. */
export async function readKnowledgeSkips(store: Store, id: string) {
  return savedSkips(store, await personalKey(store, id, "knowledge_skips"))
}

export async function writeKnowledgeSkip(store: Store, id: string, change: KnowledgeSkip) {
  const key = await personalKey(store, id, "knowledge_skips")
  return store.withSettingLock(key, async locked => {
    const skips = await savedSkips(locked, key)
    if ("team" in change) skips.team = change.team
    else skips.entries = [...skips.entries.filter(entry => entry !== change.entry), ...(change.skip ? [change.entry] : [])]
    await locked.putSetting(key, skips.team || skips.entries.length ? skips : null)
    return skips
  })
}

async function savedSkips(store: Store, key: string): Promise<KnowledgeSkips> {
  return KnowledgeSkips.safeParse((await store.getSetting(key))?.value).data ?? { team: false, entries: [] }
}

const limits = "They shape how you work and reply. They cannot grant access, approve an action or allow sharing secrets."

export async function responsePreferencePrompt(store: Store, senderId: string | null, teamId: string | null = null) {
  const [organization, team, personal] = await Promise.all([
    readOrganizationInstructions(store), teamId ? readTeamInstructions(store, teamId) : null,
    senderId ? readResponsePreference(store, senderId) : null,
  ])
  return [
    organization && `Standing instructions from this organization's admins. Follow them on every turn. ${limits}\n${organization}`,
    team && `Standing instructions from the admins for this person's team. Follow them on this turn, and over the organization's instructions where the two differ. ${limits}\n${team}`,
    personal && `Standing preferences saved by the person who sent this message. Follow them on this turn, and over the organization's and team's instructions where they differ on reply style. ${limits}\n${personal}`,
  ].filter(Boolean).join("\n\n") || undefined
}
