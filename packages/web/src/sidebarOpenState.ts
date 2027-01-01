/** Which sidebar sections, projects and groups the user opened or closed, remembered per browser. */

const storageKey = "moyai-sidebar-open"
/** Session ids come and go, so only the most recently made choices are kept. */
const MAX_CHOICES = 300
const MAX_LENGTH = 200

/** true is open and false is closed. A string is closed too: it names what was showing inside when the user
    closed it (space-separated, such as the open session's id), so the same thing does not reopen it. */
type Choice = boolean | string

let choices = new Map<string, Choice>()
/** The stored text `choices` was last read from or written as. */
let loaded: string | null = null
/** Opened for now because something inside is showing. Not the user's choice, so it lasts only as long as the page. */
const revealed = new Set<string>()
const listeners = new Set<() => void>()

function parse(raw: string | null) {
  const parsed = new Map<string, Choice>()
  if (!raw) return parsed
  try {
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== "object" || Array.isArray(value)) return parsed
    for (const [key, choice] of Object.entries(value).slice(-MAX_CHOICES)) {
      const valid = typeof choice === "boolean" || (typeof choice === "string" && choice !== "" && choice.length <= MAX_LENGTH)
      if (valid && key.length <= MAX_LENGTH) parsed.set(key, choice)
    }
  } catch { /* Unreadable text holds no choices. */ }
  return parsed
}

/** Takes up what storage holds when it changed. A failed read or write leaves this page's choices as they are. */
function load() {
  try {
    const raw = localStorage.getItem(storageKey)
    if (raw === loaded) return
    loaded = raw
    choices = parse(raw)
  } catch { /* Storage is unavailable (including outside a browser). */ }
}

/** This page's choices. With no subscribers nothing listens for another tab's change, so an idle page rereads what was saved. */
function current() {
  if (!listeners.size) load()
  return choices
}

function save(key: string, choice: Choice | undefined) {
  if (key.length > MAX_LENGTH || current().get(key) === choice) return
  // Reinserting moves the key to the end, so the oldest choices are the first to go.
  choices.delete(key)
  if (choice !== undefined) choices.set(key, typeof choice === "string" ? choice.slice(0, MAX_LENGTH) : choice)
  for (const oldest of choices.keys()) {
    if (choices.size <= MAX_CHOICES) break
    choices.delete(oldest)
  }
  try {
    const text = JSON.stringify(Object.fromEntries(choices))
    localStorage.setItem(storageKey, text)
    loaded = text
  } catch { /* Keep the choice for this page when storage is unavailable. */ }
}

function changed() {
  listeners.forEach(notify => notify())
}

/** Whether one collapsible is open, or undefined when nothing has opened or closed it and its default applies. */
export function sidebarOpen(key: string): boolean | undefined {
  const choice = current().get(key)
  if (choice === undefined) return revealed.has(key) || undefined
  return choice === true
}

/** Records a toggle by hand. `showing` names what is inside right now that would otherwise reveal it again. */
export function setSidebarOpen(key: string, open: boolean, showing?: string | null) {
  const before = sidebarOpen(key)
  revealed.delete(key)
  save(key, open || showing || false)
  if (before !== open) changed()
}

/** Opens a collapsible because something inside it is showing, unless the user closed it around that. It then
    stays open for the page. Only a closed choice it overrides is saved, by being dropped. */
export function revealSidebarOpen(key: string, showing?: string) {
  const choice = current().get(key)
  const closedAround = typeof choice === "string" ? choice.split(" ") : []
  if (showing?.split(" ").every(item => closedAround.includes(item))) return
  if (sidebarOpen(key)) return
  revealed.add(key)
  save(key, undefined)
  changed()
}

/** Another tab changed the choices. */
function onStorage(event: StorageEvent) {
  if (event.key !== storageKey && event.key !== null) return
  load()
  changed()
}

export function subscribeSidebarOpen(onChange: () => void) {
  if (!listeners.size) {
    load()
    window.addEventListener("storage", onStorage)
  }
  listeners.add(onChange)
  return () => {
    listeners.delete(onChange)
    if (!listeners.size) window.removeEventListener("storage", onStorage)
  }
}

/** Forgets every choice on this page, so each test starts from the defaults. */
export function forgetSidebarOpen() {
  choices = new Map()
  loaded = null
  revealed.clear()
}
