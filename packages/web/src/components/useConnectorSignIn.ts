import React from "react"
import type { GatewayMcpServer } from "@moyai/shared"

/** The callback page announces a finished sign-in here. Same origin only, and it only prompts a status reload. */
export const CONNECTOR_CHANNEL = "moyai-connector"

export const connectorStartPath = (id: string) => `/api/integrations/connectors/${encodeURIComponent(id)}/oauth/start`

/** Servers this person can sign in to from Moyai itself, without opening the gateway. */
export const canSignInHere = (server: Pick<GatewayMcpServer, "authStatus" | "needsOAuthClient" | "byok">) =>
  Boolean(server.authStatus && server.authStatus !== "connected" && !server.needsOAuthClient && !server.byok)

/**
 * Signs in to a connector in a small window beside the page, so the person stays where they were.
 * `settled` runs when a sign-in window is gone or reports success. It does not say whether the sign-in
 * worked: the message can be missed (another origin in development, a window closed first), so callers
 * reload the real status.
 */
export function useConnectorSignIn(settled: (serverId: string) => void) {
  const [pending, setPending] = React.useState<string>()
  const popup = React.useRef<Window | null>(null)
  const pendingId = React.useRef<string>(undefined)
  const latest = React.useRef(settled)
  latest.current = settled

  React.useEffect(() => {
    if (!pending) return
    const finish = () => {
      // A newer sign-in has taken over the window; this listener is about to be replaced.
      if (pendingId.current !== pending) return
      popup.current?.close()
      popup.current = null
      pendingId.current = undefined
      setPending(undefined)
      latest.current(pending)
    }
    const channel = new BroadcastChannel(CONNECTOR_CHANNEL)
    // Only the sign-in this page is waiting on settles here. A window replaced by a later sign-in still
    // finishes on its own, and its status shows on the next reload.
    channel.onmessage = event => { if (event.data?.serverId === pending) finish() }
    const closed = window.setInterval(() => { if (popup.current?.closed) finish() }, 400)
    return () => { channel.close(); window.clearInterval(closed) }
  }, [pending])

  // The window is deliberately left open when this page goes away. Effect cleanups also run when a view is
  // only hidden, and closing there would cancel a sign-in in progress. A window left behind is harmless:
  // the callback stores the credential and closes it.

  /** False when the browser blocked the window, so the caller can fall back to a plain link. */
  const start = React.useCallback((serverId: string) => {
    if (popup.current && !popup.current.closed) {
      if (pendingId.current === serverId) {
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
    opened.location.href = connectorStartPath(serverId)
    popup.current = opened
    pendingId.current = serverId
    setPending(serverId)
    return true
  }, [])

  return { pending, start }
}
