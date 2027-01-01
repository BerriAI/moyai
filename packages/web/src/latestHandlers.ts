import React from "react"

type Handler = (...args: unknown[]) => unknown

function sameValues(a: Record<string, unknown>, b: Record<string, unknown>) {
  const names = Object.keys(a)
  return names.length === Object.keys(b).length && names.every(name => Object.hasOwn(b, name) && Object.is(a[name], b[name]))
}

/**
 * The same values, with each function swapped for one that keeps its identity across renders and runs the
 * version from the last render React put on screen. Handlers written inline can then go to a memoized
 * component without redrawing it. The returned object is the previous one for as long as nothing in it
 * changed. Only for functions called after rendering, such as event handlers.
 */
export function useLatestHandlers<T extends object | undefined>(values: T): T {
  const latest = React.useRef<Record<string, unknown> | undefined>(values as Record<string, unknown> | undefined)
  // Taken up once the render is on screen. One that React sets aside, throws away or keeps hidden must not change
  // what a handler does: a send still waiting in a page the person left has to act for the page it was sent from.
  React.useLayoutEffect(() => { latest.current = values as Record<string, unknown> | undefined })
  const [handlers] = React.useState(() => new Map<string, Handler>())
  const held = React.useRef<Record<string, unknown> | undefined>(undefined)
  if (!values) return values
  const next: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(values)) {
    if (typeof value !== "function") {
      next[name] = value
      continue
    }
    let handler = handlers.get(name)
    if (!handler) {
      handler = (...args) => {
        const current = latest.current?.[name]
        return typeof current === "function" ? current(...args) : undefined
      }
      handlers.set(name, handler)
    }
    next[name] = handler
  }
  if (!held.current || !sameValues(held.current, next)) held.current = next
  return held.current as T
}

/**
 * Memoizes a component whose parent builds its handlers on every render, so it redraws only when its
 * data changes. Every function it is given must be a handler, as described on useLatestHandlers.
 */
export function withLatestHandlers<P extends object>(Component: React.ComponentType<P>) {
  const Memoized = React.memo(Component) as unknown as React.ComponentType<P>
  function LatestHandlers(props: P) {
    return React.createElement(Memoized, useLatestHandlers(props))
  }
  LatestHandlers.displayName = `LatestHandlers(${Component.displayName || Component.name})`
  return LatestHandlers
}
