import React from "react"
import { useNavigate } from "react-router"
import { DESKTOP_SIGN_IN_PATH, DesktopSignInRequest, type DesktopBridge, type Session } from "@moyai/shared"

declare global {
  interface Window { moyaiDesktop?: DesktopBridge }
}

/** Present only inside the desktop app. */
export const desktop = typeof window === "undefined" ? undefined : window.moyaiDesktop

const REQUEST_KEY = "moyai:desktop-sign-in"
// Shorter than the ten minutes the app listens, so a tab never approves a sign-in the app gave up on.
const REQUEST_MS = 9 * 60_000
type RequestStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

function defaultStorage(): RequestStorage | null {
  try { return window.sessionStorage } catch { return null }
}

/** A desktop sign-in stays in this tab through the identity provider redirect, until it finishes or expires. */
export function readDesktopRequest(
  page: Pick<Location, "pathname" | "search">, storage = defaultStorage(), now = Date.now(),
): { request: DesktopSignInRequest; expires: number } | null {
  try {
    if (page.pathname === DESKTOP_SIGN_IN_PATH) {
      const request = DesktopSignInRequest.parse(Object.fromEntries(new URLSearchParams(page.search)))
      const pending = { request, expires: now + REQUEST_MS }
      storage?.setItem(REQUEST_KEY, JSON.stringify(pending))
      return pending
    }
    const saved = JSON.parse(storage?.getItem(REQUEST_KEY) ?? "null") as { request: unknown; expires: number } | null
    if (saved && saved.expires > now) return { request: DesktopSignInRequest.parse(saved.request), expires: saved.expires }
  } catch { /* An invalid link opens Moyai as usual. */ }
  clearDesktopRequest(storage)
  return null
}

export function clearDesktopRequest(storage = defaultStorage()): void {
  try { storage?.removeItem(REQUEST_KEY) } catch { /* Storage is optional. */ }
}

const working = new Set<Session["status"]>(["allocating", "running"])
type SessionState = Pick<Session, "id" | "title" | "status" | "parentSessionId">

/** Sessions that stopped working, or started waiting for approval, since the last list. */
export function sessionAlerts(previous: ReadonlyMap<string, Session["status"]>, sessions: SessionState[]) {
  return sessions.flatMap(({ id, title, status, parentSessionId }) => {
    const before = previous.get(id)
    if (parentSessionId || !before || before === status) return []
    if (status === "waiting_approval") return [{ id, title, body: "Needs your approval" }]
    if (working.has(status) || status === "archived" || !(working.has(before) || before === "waiting_approval")) return []
    return [{ id, title, body: status === "failed" ? "Failed" : "Finished" }]
  })
}

export const UnseenSessions = React.createContext<ReadonlySet<string>>(new Set())
/** Sessions that finished or failed and have not been opened since. The sidebar keeps them in Active until they are. */
export const UnopenedSessions = React.createContext<ReadonlySet<string>>(new Set())

const finished = new Set<Session["status"]>(["idle", "checkpointing", "paused"])
const stopped = new Set<Session["status"]>([...finished, "failed"])

export function updateUnseen(
  previous: ReadonlySet<string>, current: ReadonlyMap<string, Session["status"]>,
  alerts: { id: string }[], viewed: string | null, counts: ReadonlySet<Session["status"]> = finished,
): ReadonlySet<string> {
  const next = new Set(previous)
  for (const { id } of alerts) next.add(id)
  for (const id of next) {
    const status = current.get(id)
    // Only finishes count, including ones first seen while the sandbox suspends.
    // Failures and approval requests still get native alerts, not completion dots.
    if (id === viewed || !status || !counts.has(status)) next.delete(id)
  }
  return next.size === previous.size && [...next].every(id => previous.has(id)) ? previous : next
}

export function useDesktopApp(sessions: Session[], activeSessionId: string | null, actions: {
  newSession(): void
  showSessions(): void
}) {
  const navigate = useNavigate()
  const latest = React.useRef(actions)
  latest.current = actions
  const statuses = React.useRef(new Map<string, Session["status"]>())
  const [unseen, setUnseen] = React.useState<ReadonlySet<string>>(() => new Set())
  const [unopened, setUnopened] = React.useState<ReadonlySet<string>>(() => new Set())

  React.useEffect(() => {
    const viewed = document.hasFocus() ? activeSessionId : null
    const alerts = sessionAlerts(statuses.current, sessions).filter(alert => alert.id !== viewed)
    const current = new Map(sessions.map(session => [session.id, session.status]))
    statuses.current = current
    for (const { id, title, body } of alerts) {
      desktop?.notify({ title, body, path: `/sessions/${encodeURIComponent(id)}` })
    }
    setUnseen(previous => updateUnseen(previous, current, alerts, viewed))
    setUnopened(previous => updateUnseen(previous, current, alerts, viewed, stopped))

    const markSeen = () => {
      setUnseen(previous => updateUnseen(previous, current, [], activeSessionId))
      setUnopened(previous => updateUnseen(previous, current, [], activeSessionId, stopped))
    }
    window.addEventListener("focus", markSeen)
    return () => window.removeEventListener("focus", markSeen)
  }, [sessions, activeSessionId])

  React.useEffect(() => { desktop?.setBadge(unseen.size) }, [unseen.size])

  // Signing out unmounts the workspace without leaving the page.
  React.useEffect(() => () => desktop?.setBadge(0), [])

  React.useEffect(() => desktop?.onCommand(command => {
    // The sessions pane may only appear after the next render.
    const inPane = (selector: string, use: (elements: NodeListOf<HTMLElement>) => void) => {
      latest.current.showSessions()
      requestAnimationFrame(() => requestAnimationFrame(() => use(document.querySelectorAll(`.recent-sessions ${selector}`))))
    }
    switch (command.type) {
      case "new-session": return latest.current.newSession()
      case "search": return inPane(".sidebar-search input", ([input]) => input?.focus())
      case "session": return inPane(".sidebar-session-link", rows => rows[command.index]?.click())
      case "open": return void navigate(command.path)
    }
  }), [navigate])

  return { unseen, unopened }
}
