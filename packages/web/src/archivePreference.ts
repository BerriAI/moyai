/** How long a quiet session sits before the UI tucks it into the Archive. 0 means never. */

export const archiveAfterChoices = [1, 2, 3, 7, 14, 30, 0] as const
export type ArchiveAfterDays = (typeof archiveAfterChoices)[number]

const storageKey = "moyai-archive-after-days"
const changeEvent = "moyai:archive-after-change"
const DEFAULT_DAYS: ArchiveAfterDays = 2

function saved(): ArchiveAfterDays {
  try {
    const raw = localStorage.getItem(storageKey)
    // getItem returns null when unset, and Number(null) is 0: an absent choice must not read as "Never".
    if (raw !== null && (archiveAfterChoices as readonly number[]).includes(Number(raw))) return Number(raw) as ArchiveAfterDays
  } catch { /* Use the default when storage is unavailable (including outside a browser). */ }
  return DEFAULT_DAYS
}

let preference = saved()
// A choice that never reached storage must not be clobbered by rereading storage.
let unsaved = false

let subscribers = 0

export function archiveAfterDays(): ArchiveAfterDays {
  // With no subscribers nothing listens for another tab's change, so an idle page rereads the saved choice.
  if (!subscribers && !unsaved) preference = saved()
  return preference
}

/** Milliseconds of quiet before auto-archiving, or null when it is turned off. */
export function archiveAfterMs(): number | null {
  const days = archiveAfterDays()
  return days === 0 ? null : days * 24 * 3600_000
}

export function setArchiveAfterDays(days: ArchiveAfterDays) {
  preference = days
  unsaved = true
  try {
    localStorage.setItem(storageKey, String(days))
    unsaved = false
  } catch { /* Keep the choice for this page when storage is unavailable. */ }
  window.dispatchEvent(new Event(changeEvent))
}

export function subscribeArchiveAfter(onChange: () => void) {
  subscribers++
  const onStorage = (event: StorageEvent) => {
    if (event.key !== storageKey && event.key !== null) return
    preference = saved()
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
