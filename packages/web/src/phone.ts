import React from "react"

/** The width where the sidebar becomes a drawer. mobile.css styles the same range. */
const query = typeof window === "undefined" ? undefined : window.matchMedia?.("(max-width: 720px)")

function subscribe(changed: () => void) {
  query?.addEventListener("change", changed)
  return () => query?.removeEventListener("change", changed)
}

/** True at phone width, for the few places where the phone shows different controls and not only different styles. */
export const usePhone = () => React.useSyncExternalStore(subscribe, () => query?.matches ?? false, () => false)
