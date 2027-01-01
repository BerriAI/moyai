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
 * `settled` runs once the window is gone: `connected` only says the callback page reported success,
 * so callers reload the real status instead of trusting it.
 */
export function useConnectorSignIn(settled: (serverId: string, connected: boolean) => void) {
  const [pending, setPending] = React.useState<string>()
  const popup = React.useRef<Window | null>(null)
  const latest = React.useRef(settled)
  latest.current = settled

  React.useEffect(() => {
    if (!pending) return
    const finish = (connected: boolean) => {
      popup.current?.close()
      popup.current = null
      setPending(undefined)
      latest.current(pending, connected)
    }
    const channel = new BroadcastChannel(CONNECTOR_CHANNEL)
    channel.onmessage = event => { if (event.data?.serverId === pending) finish(true) }
    const closed = window.setInterval(() => { if (popup.current?.closed) finish(false) }, 400)
    return () => { channel.close(); window.clearInterval(closed) }
  }, [pending])

  /** False when the browser blocked the window, so the caller can fall back to a plain link. */
  const start = React.useCallback((serverId: string) => {
    const width = 520, height = 700
    const left = window.screenX + Math.max(0, (window.outerWidth - width) / 2)
    const top = window.screenY + Math.max(0, (window.outerHeight - height) / 2)
    // One sign-in at a time: a window on the provider's origin is no longer ours to close, so bring it forward.
    if (popup.current && !popup.current.closed) {
      popup.current.focus()
      return true
    }
    const opened = window.open("about:blank", "moyai-connector", `popup,width=${width},height=${height},left=${left},top=${top}`)
    if (!opened) return false
    // The provider's pages must not be able to navigate this tab. We keep our handle to close the window.
    opened.opener = null
    opened.location.href = connectorStartPath(serverId)
    popup.current = opened
    setPending(serverId)
    return true
  }, [])

  return { pending, start }
}
