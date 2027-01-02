import type { Session } from "@moyai/shared"

/** Which desktop alerts this Mac shows. The browser sends none, so the choice stays in the desktop app. */
export type NotificationPreference = {
  all: boolean
  automations: boolean
  bots: boolean
  /** Whether alerts still show while the app is in front. */
  focused: boolean
  muted: readonly string[]
}
export type MuteKind = "session" | "automation" | "bot"

const storageKey = "moyai-notifications"
const defaults: NotificationPreference = { all: true, automations: true, bots: true, focused: true, muted: [] }

export function parseNotificationPreference(raw: string | null): NotificationPreference {
  try {
    const saved = JSON.parse(raw ?? "null") as Partial<Record<keyof NotificationPreference, unknown>> | null
    if (saved && typeof saved === "object") return {
      all: saved.all !== false, automations: saved.automations !== false, bots: saved.bots !== false,
      focused: saved.focused !== false,
      muted: Array.isArray(saved.muted) ? saved.muted.filter(key => typeof key === "string") : [],
    }
  } catch { /* An unreadable choice falls back to every alert. */ }
  return defaults
}

function saved() {
  try { return parseNotificationPreference(localStorage.getItem(storageKey)) } catch { return defaults }
}

let preference = saved()
const listeners = new Set<() => void>()

export const notificationPreference = () => preference

export function setNotificationPreference(change: Partial<NotificationPreference>) {
  preference = { ...preference, ...change }
  try { localStorage.setItem(storageKey, JSON.stringify(preference)) } catch { /* Keep the choice for this page when storage is unavailable. */ }
  listeners.forEach(notify => notify())
}

export function subscribeNotificationPreference(onChange: () => void) {
  listeners.add(onChange)
  return () => { listeners.delete(onChange) }
}

const muteKey = (kind: MuteKind, id: string) => `${kind}:${id}`

export function isMuted({ muted }: NotificationPreference, kind: MuteKind, id: string) {
  return muted.includes(muteKey(kind, id))
}

export function setMuted(kind: MuteKind, id: string, mute: boolean) {
  const key = muteKey(kind, id)
  const others = preference.muted.filter(value => value !== key)
  setNotificationPreference({ muted: mute ? [...others, key] : others })
}

/** An automation a bot runs answers to both switches and both mutes. */
export function allowsAlert(preference: NotificationPreference, session: Pick<Session, "id" | "botId" | "automationId">, appFocused: boolean) {
  const { id, botId, automationId } = session
  if (!preference.all || (appFocused && !preference.focused) || isMuted(preference, "session", id)) return false
  if (automationId && (!preference.automations || isMuted(preference, "automation", automationId))) return false
  return !(botId && (!preference.bots || isMuted(preference, "bot", botId)))
}
