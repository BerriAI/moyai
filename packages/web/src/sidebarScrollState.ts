import React from "react"

/** How far each sidebar list is scrolled, remembered per tab, so a list that was closed, swapped out or reloaded
    comes back where it was left and not at the top. */

const storageKey = "moyai-sidebar-scroll"
const MAX_LISTS = 50
const MAX_LENGTH = 200

let positions: Map<string, number> | undefined

function load() {
  if (positions) return positions
  positions = new Map()
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(storageKey) ?? "null")
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [key, top] of Object.entries(value).slice(-MAX_LISTS)) {
        if (key.length <= MAX_LENGTH && typeof top === "number" && Number.isFinite(top) && top > 0) positions.set(key, top)
      }
    }
  } catch { /* Storage is unavailable or unreadable, so every list starts at the top. */ }
  return positions
}

/** How far down a list was left, or 0 when it was at the top or never scrolled. */
export function sidebarScroll(key: string) {
  return load().get(key) ?? 0
}

/** Records where a list is now. Scrolling calls this often, so it only reaches storage through saveSidebarScroll. */
export function setSidebarScroll(key: string, top: number) {
  if (key.length > MAX_LENGTH) return
  const lists = load()
  // Reinserting moves the list to the end, so the ones untouched for longest are the first to go.
  lists.delete(key)
  if (Number.isFinite(top) && top > 0) lists.set(key, Math.round(top))
  for (const oldest of lists.keys()) {
    if (lists.size <= MAX_LISTS) break
    lists.delete(oldest)
  }
}

/** Writes the positions down so a reload finds them. */
export function saveSidebarScroll() {
  try { sessionStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(load()))) }
  catch { /* Keep the positions for this page when storage is unavailable. */ }
}

/** What the scroll element has to offer: a real element in the page, or a stand-in under test. */
type Scroller = Pick<HTMLElement, "scrollTop" | "addEventListener" | "removeEventListener">

const userInput = ["pointerdown", "wheel", "touchstart", "keydown"] as const

/** Keeps one list's scroll position under `key`: puts the list back where it was left, then follows it as it scrolls.
    Returns what to call when the list goes away. With `restore` off the list stays where it is and is only followed,
    for an opening that asks for a place of its own. */
export function rememberSidebarScroll(node: Scroller, key: string, restore = true) {
  // The rows can arrive after the list does (a reload fetches them), so a position further down than the list
  // is long yet is tried again as the list grows, until it is reached or the user scrolls somewhere themselves.
  let wanted = restore ? sidebarScroll(key) : 0
  let grown: MutationObserver | undefined
  const settle = () => { wanted = 0; grown?.disconnect(); grown = undefined }
  const place = () => {
    node.scrollTop = wanted
    if (node.scrollTop >= wanted - 1) settle()
  }
  if (wanted) {
    place()
    if (wanted && typeof MutationObserver !== "undefined" && node instanceof Node) {
      grown = new MutationObserver(place)
      grown.observe(node, { childList: true, subtree: true })
    }
  }
  // A list still on its way to its place has not been moved by the user, so where it is now is not worth keeping.
  const onScroll = () => { if (!wanted) setSidebarScroll(key, node.scrollTop) }
  // The user takes over a list still on its way. On a list at rest, a tap can close it before the browser reports
  // the scroll that led to the tap, so the tap records where the list is.
  const onInput = () => { if (wanted) settle(); else setSidebarScroll(key, node.scrollTop) }
  node.addEventListener("scroll", onScroll, { passive: true })
  for (const type of userInput) node.addEventListener(type, onInput, { passive: true })
  // A reload or a closed tab gives no chance to clean up, so the positions are written as the page is hidden.
  const page = typeof window === "undefined" ? undefined : window
  page?.addEventListener("pagehide", saveSidebarScroll)
  return () => {
    settle()
    node.removeEventListener("scroll", onScroll)
    for (const type of userInput) node.removeEventListener(type, onInput)
    page?.removeEventListener("pagehide", saveSidebarScroll)
    saveSidebarScroll()
  }
}

/** A ref for a sidebar list that keeps its scroll position under `key`. Without a key the list is left alone:
    one showing search results, say, whose position says nothing about the list it stands in for. */
export function useSidebarScroll(key: string | undefined, restore = true) {
  return React.useCallback((node: HTMLElement | null) => node && key ? rememberSidebarScroll(node, key, restore) : undefined, [key, restore])
}

/** Forgets every position on this page, so each test starts from the top. */
export function forgetSidebarScroll() {
  positions = undefined
}
