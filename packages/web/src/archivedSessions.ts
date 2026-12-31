/** Sessions someone filed by hand: into the Archive, or back out of it. Like the auto-archive window, the choice
    lives in this browser. It holds until the session is active again, so new work always resurfaces. */
import type { Session } from "@moyai/shared"

type Filed = Pick<Session, "id" | "lastActiveAt">
type Choice = { at: number; archived: boolean }

const storageKey = "moyai-archived-sessions"
const changeEvent = "moyai:archived-sessions-change"
/** Stale choices are only found when their session is next read, so the newest ones are kept and the rest dropped. */
const MAX_CHOICES = 500

function saved(): Map<string, Choice> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "{}")
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return new Map(Object.entries(raw as Record<string, Choice>)
        .filter(([, choice]) => typeof choice?.at === "number" && typeof choice.archived === "boolean"))
    }
  } catch { /* Start empty when storage is unavailable (including outside a browser) or holds something else. */ }
  return new Map()
}

let choices = saved()
// Choices that never reached storage must not be clobbered by rereading storage.
let unsaved = false
let subscribers = 0
let version = 0

function current() {
  // With no subscribers nothing listens for another tab's change, so an idle page rereads the saved choices.
  if (!subscribers && !unsaved) choices = saved()
  return choices
}

/** True when filed into the Archive by hand, false when taken back out, undefined when there is no choice
    or the session has been active since it was made. */
export function archiveChoice(session: Filed): boolean | undefined {
  const choice = current().get(session.id)
  return choice && choice.at >= Date.parse(session.lastActiveAt) ? choice.archived : undefined
}

export function setSessionsArchived(sessions: Filed[], archived: boolean, now = Date.now()) {
  const next = new Map(current())
  for (const session of sessions) {
    next.delete(session.id) // Reinsert so the newest choices sit last.
    // A browser clock behind the server's must not make a fresh choice look older than the session's last activity.
    next.set(session.id, { at: Math.max(now, Date.parse(session.lastActiveAt) || 0), archived })
  }
  choices = new Map([...next].slice(-MAX_CHOICES))
  unsaved = true
  try {
    localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(choices)))
    unsaved = false
  } catch { /* Keep the choices for this page when storage is unavailable. */ }
  version++
  window.dispatchEvent(new Event(changeEvent))
}

/** Changes on every edit, here or in another tab, so views regroup. */
export function archivedSessionsVersion() {
  return version
}

export function subscribeArchivedSessions(onChange: () => void) {
  subscribers++
  const onStorage = (event: StorageEvent) => {
    if (event.key !== storageKey && event.key !== null) return
    choices = saved()
    version++
    onChange()
  }
  window.addEventListener(changeEvent, onChange)
  window.addEventListener("storage", onStorage)
  return () => {
    subscribers--
    window.removeEventListener(changeEvent, onChange)
    window.removeEventListener("storage", onStorage)
  }
}
