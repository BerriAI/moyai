import React from "react"
import { isDotSession, type Page } from "@moyai/shared"
import type { AppRoute } from "./appRoute"

const STORAGE_KEY = "moyai-pages-today"
type Visits = { day: string; pages: string[] }

export function pageForRoute(route: AppRoute): Page {
  switch (route.tab) {
    case "sessions": return !route.sessionId ? "home" : isDotSession({ id: route.sessionId }) ? "dot" : "session"
    case "customizations": return route.section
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

// One tab at a time, so two tabs can't both report the first visit. Browsers only offer locks on HTTPS and localhost.
async function oneTabAtATime(work: () => Promise<void>): Promise<void> {
  await (globalThis.navigator?.locks ? navigator.locks.request(STORAGE_KEY, work) : work())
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
 * never needs to know who visited, and only once the server has counted the view.
 */
export async function reportView(page: Page, post = postView, storage = browserStorage, now = new Date(), exclusive = oneTabAtATime): Promise<void> {
  const day = now.toISOString().slice(0, 10)
  await exclusive(async () => {
    const firstToday = !pagesOn(day, storage).includes(page)
    if (await post(page, firstToday) && firstToday) {
      storage.setItem(STORAGE_KEY, JSON.stringify({ day, pages: [...pagesOn(day, storage), page] }))
    }
  })
}

/** Counts a view each time the page changes. Sends only the page name; failures are ignored. */
export function usePageUsage(route: AppRoute): void {
  const page = pageForRoute(route)
  React.useEffect(() => { void reportView(page).catch(() => {}) }, [page])
}
