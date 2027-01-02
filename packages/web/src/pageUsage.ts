import React from "react"
import type { Page } from "@moyai/shared"
import type { AppRoute } from "./appRoute"

const STORAGE_KEY = "moyai-pages-today"
type Visits = { day: string; pages: string[] }

/** The page a route counts as. A plugin's tab is not a page the server counts. */
export function pageForRoute(route: AppRoute): Page | null {
  switch (route.tab) {
    case "sessions": return route.sessionId ? "session" : "home"
    case "customizations": return route.section
    case "plugin": return null
    default: return route.tab
  }
}

type VisitStorage = Pick<Storage, "getItem" | "setItem">

/** Falls back to memory when the browser blocks storage or a write fails, and reads that copy until a write works again. */
export function resilientStorage(open: () => VisitStorage): VisitStorage {
  const unsaved = new Map<string, string>()
  return {
    getItem: key => {
      const value = unsaved.get(key)
      if (value !== undefined) return value
      try { return open().getItem(key) } catch { return null }
    },
    setItem: (key, value) => {
      try { open().setItem(key, value); unsaved.delete(key) } catch { unsaved.set(key, value) }
    },
  }
}

const browserStorage = resilientStorage(() => localStorage)

function pagesOn(day: string, storage: VisitStorage): string[] {
  try {
    const saved = JSON.parse(storage.getItem(STORAGE_KEY) ?? "null") as Visits | null
    if (saved?.day === day && Array.isArray(saved.pages)) return saved.pages
  } catch { /* Start the day over. */ }
  return []
}

/** Marks `page` as opened today, or undoes that. Returns whether anything changed. */
function markVisit(page: Page, visited: boolean, storage: VisitStorage, now: Date): boolean {
  const day = now.toISOString().slice(0, 10)
  const pages = pagesOn(day, storage)
  if (pages.includes(page) === visited) return false
  storage.setItem(STORAGE_KEY, JSON.stringify({ day, pages: visited ? [...pages, page] : pages.filter(saved => saved !== page) }))
  return true
}

// Keeps two tabs from both claiming the first visit. Browsers only offer locks on HTTPS and localhost.
async function oneTabAtATime(work: () => boolean): Promise<boolean> {
  return globalThis.navigator?.locks ? await navigator.locks.request(STORAGE_KEY, work) : work()
}

async function postView(page: Page, firstToday: boolean): Promise<boolean> {
  const response = await fetch("/api/usage/page", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ page, firstToday }),
    keepalive: true,
    signal: AbortSignal.timeout(10_000),
  })
  return response.ok && (await response.json() as { counted: boolean }).counted
}

/**
 * Reports a view and whether it is this browser's first to `page` this UTC day. That is remembered here so the server
 * never needs to know who visited. It is saved before sending, because the browser may close the page before the
 * answer arrives, and undone for that same day if the server didn't count the view.
 */
export async function reportView(page: Page, post = postView, storage = browserStorage, now = () => new Date(), exclusive = oneTabAtATime): Promise<void> {
  let openedAt = now()
  const firstToday = await exclusive(() => markVisit(page, true, storage, openedAt = now()))
  let counted = false
  try {
    counted = await post(page, firstToday)
  } finally {
    if (firstToday && !counted) await exclusive(() => markVisit(page, false, storage, openedAt))
  }
}

/** Counts a view each time the page changes. Sends only the page name; failures are ignored. */
export function usePageUsage(route: AppRoute): void {
  const page = pageForRoute(route)
  React.useEffect(() => { if (page) void reportView(page).catch(() => {}) }, [page])
}
