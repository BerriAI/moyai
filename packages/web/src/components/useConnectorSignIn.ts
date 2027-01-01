import React from "react"
import type { GatewayMcpServer } from "@moyai/shared"

/** The callback page announces a finished sign-in here. Same origin only, and it only prompts a status reload. */
export const CONNECTOR_CHANNEL = "moyai-connector"

export const connectorStartPath = (id: string) => `/api/integrations/connectors/${encodeURIComponent(id)}/oauth/start`

/** The start path for the sign-in window, marked so the result page knows it may close that window. */
const signInWindowPath = (id: string) => `${connectorStartPath(id)}?popup=1`

/** Servers this person can sign in to from Moyai itself, without opening the gateway. */
export const canSignInHere = (server: Pick<GatewayMcpServer, "authStatus" | "needsOAuthClient" | "byok">) =>
  Boolean(server.authStatus && server.authStatus !== "connected" && !server.needsOAuthClient && !server.byok)

/**
 * Signs in to a connector in a small window beside the page, so the person stays where they were.
 * `settled` runs when a sign-in this page started reports success or its window is gone, possibly both.
 * It does not say whether the sign-in worked: the message can be missed (another origin in development),
 * so callers reload the real status. `waiting` is false for a report that arrives after the page stopped
 * waiting on that window, when the person may have moved on to something else.
 */
export function useConnectorSignIn(settled: (serverId: string, waiting: boolean) => void) {
  const [pending, setPending] = React.useState<string>()
  const popup = React.useRef<Window | null>(null)
  const pendingId = React.useRef<string>(undefined)
  const latest = React.useRef(settled)
  latest.current = settled

  // Sign-ins this page started and has not yet seen finish.
  const started = React.useRef(new Set<string>())

  // The callback page's message is the only proof a sign-in finished, so listen for as long as the page is up.
  React.useEffect(() => {
    const channel = new BroadcastChannel(CONNECTOR_CHANNEL)
    channel.onmessage = event => {
      const serverId: unknown = event.data?.serverId
      if (typeof serverId !== "string" || !started.current.delete(serverId)) return
      const waiting = pendingId.current === serverId
      if (waiting) {
        popup.current?.close()
        popup.current = null
        pendingId.current = undefined
        setPending(undefined)
      }
      latest.current(serverId, waiting)
    }
    return () => channel.close()
  }, [])

  // `closed` also reads true once a provider page cuts our handle to its window, so a closed window only ends
  // the waiting state and prompts a status reload. A sign-in that finishes later still reports above.
  React.useEffect(() => {
    if (!pending) return
    const closed = window.setInterval(() => {
      if (pendingId.current !== pending || !popup.current?.closed) return
      popup.current = null
      pendingId.current = undefined
      setPending(undefined)
      latest.current(pending, true)
    }, 400)
    return () => window.clearInterval(closed)
  }, [pending])

  // The window is deliberately left open when this page goes away. Effect cleanups also run when a view is
  // only hidden, and closing there would cancel a sign-in in progress. A window left behind is harmless:
  // the callback stores the credential and closes it.

  /** False when the browser blocked the window, so the caller can fall back to a plain link. */
  const start = React.useCallback((serverId: string) => {
    if (popup.current && !popup.current.closed) {
      if (pendingId.current === serverId) {
        // A window still on one of our own pages is sitting on an error page that says to retry from here, so
        // start over in it. On the gateway's or the provider's pages a sign-in is under way: reading the
        // location throws there, and the window is only brought forward so nothing typed is lost.
        let ours = false
        try { ours = popup.current.location.origin === window.location.origin } catch { /* another origin */ }
        if (ours) popup.current.location.href = signInWindowPath(serverId)
        popup.current.focus()
        return true
      }
      // A different connector gets its own window; the earlier one is closed when the browser allows it.
      popup.current.close()
    }
    const width = 520, height = 700
    const left = window.screenX + Math.max(0, (window.outerWidth - width) / 2)
    const top = window.screenY + Math.max(0, (window.outerHeight - height) / 2)
    const opened = window.open("about:blank", "_blank", `popup,width=${width},height=${height},left=${left},top=${top}`)
    if (!opened) return false
    // The provider's pages must not be able to navigate this tab. We keep our handle to close the window.
    opened.opener = null
    opened.location.href = signInWindowPath(serverId)
    popup.current = opened
    pendingId.current = serverId
    started.current.add(serverId)
    setPending(serverId)
    return true
  }, [])

  return { pending, start }
}
