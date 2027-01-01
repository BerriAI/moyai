import React from "react"

/** Whether the phone menu is open, and the session group it opens at when Home sent the user there.
    Kept outside App, so opening or closing the menu renders the menu and its button, not the whole page behind it. */
interface MobileMenu { open: boolean; group?: string }

let menu: MobileMenu = { open: false }
const listeners = new Set<() => void>()

function set(next: MobileMenu) {
  if (next.open === menu.open && next.group === menu.group) return
  menu = next
  for (const listener of [...listeners]) listener()
}

function subscribe(changed: () => void) {
  listeners.add(changed)
  return () => { listeners.delete(changed) }
}

export function openMobileMenu(group?: string) { set({ open: true, group }) }

/** Calls back each time the menu opens, for work that only matters once its list is on screen. */
export function whenMobileMenuOpens(opened: () => void) {
  return subscribe(() => { if (menu.open) opened() })
}

export function closeMobileMenu() { set({ ...menu, open: false }) }

const closed: MobileMenu = { open: false }
export const useMobileMenu = () => React.useSyncExternalStore(subscribe, () => menu, () => closed)
