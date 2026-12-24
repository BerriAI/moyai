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

// Used when the browser blocks storage.
let fallback: string | null = null

function defaultStorage(): Pick<Storage, "getItem" | "setItem"> {
  return {
    getItem: key => { try { return localStorage.getItem(key) } catch { return fallback } },
    setItem: (key, value) => { try { localStorage.setItem(key, value) } catch { fallback = value } },
  }
}

/** Whether this browser is opening `page` for the first time this UTC day. Kept here so the server never needs to know who visited. */
export function firstVisitToday(page: Page, storage = defaultStorage(), now = new Date()): boolean {
  const day = now.toISOString().slice(0, 10)
  let visits: Visits = { day, pages: [] }
  try {
    const saved = JSON.parse(storage.getItem(STORAGE_KEY) ?? "null") as Visits | null
    if (saved?.day === day && Array.isArray(saved.pages)) visits = saved
  } catch { /* Start the day over. */ }
  if (visits.pages.includes(page)) return false
  storage.setItem(STORAGE_KEY, JSON.stringify({ day, pages: [...visits.pages, page] }))
  return true
}

/** Counts a view each time the page changes. Sends only the page name; failures are ignored. */
export function usePageUsage(route: AppRoute): void {
  const page = pageForRoute(route)
  React.useEffect(() => {
    void fetch("/api/usage/page", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ page, firstToday: firstVisitToday(page) }),
      keepalive: true,
    }).catch(() => {})
  }, [page])
}
