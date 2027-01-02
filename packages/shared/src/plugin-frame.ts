// What the plugin origin sends a sandboxed plugin frame: the policy header and the SDK script.
// The web app holds the other end of the channel (packages/web/src/pluginFrame.ts).

/** The version of the message contract between the app and a plugin frame. */
export const pluginProtocol = 1

/**
 * The Content-Security-Policy header the plugin origin sends with every plugin page. `sandbox` keeps the page
 * on an opaque origin even when it is opened in a tab, and only the app may frame it. It loads its own files
 * and nothing else, and fetch, XHR, WebSocket, beacons and forms are refused.
 *
 * This is not a full seal. No header stops WebRTC: Chrome ignores the CSP `webrtc` directive, so a plugin can
 * still open a peer connection and send out what it was given. Grant a plugin only data it may share.
 */
export function pluginContentPolicy(appOrigin: string) {
  return `sandbox allow-scripts; default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${appOrigin}`
}

/**
 * Every header the plugin origin sends with every response. Plugin files are public and sent without credentials,
 * so any origin may read them: a sandboxed page has an opaque origin, and the browser loads its own module scripts
 * and fonts only when the response allows that.
 */
export function pluginPageHeaders(appOrigin: string) {
  return {
    "content-security-policy": pluginContentPolicy(appOrigin),
    "access-control-allow-origin": "*",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
  }
}

/**
 * The script the plugin origin serves as the plugin's SDK, loaded before the plugin's own script. It answers only
 * the app that framed it, and hands the plugin `moyai.onData`. Data arrives on a MessagePort given to this
 * document alone, so it cannot reach a page the frame later opens.
 */
export function pluginFrameSdk(appOrigin: string) {
  return `{
  const app = ${JSON.stringify(appOrigin)}, parent = window.parent, post = parent.postMessage.bind(parent)
  const listeners = new Set()
  // Exactly the fields the contract names: anything else is dropped.
  const exact = (value, fields) => typeof value === "object" && value !== null && Object.keys(value).length === fields
  let current, port
  const deliver = data => {
    current = data
    for (const listener of listeners) try { listener(data) } catch (error) { console.error(error) }
  }
  window.addEventListener("message", event => {
    if (event.source !== parent || event.origin !== app) return
    const message = event.data
    if (!exact(message, 2) || message.moyai !== "plugin.connect" || message.v !== ${pluginProtocol} || event.ports.length !== 1) return
    port?.close()
    port = event.ports[0]
    port.onmessage = ({ data }) => {
      if (exact(data, 2) && data.type === "data" && typeof data.data === "object" && data.data !== null) deliver(data.data)
    }
  })
  Object.defineProperty(window, "moyai", { value: Object.freeze({
    /** Calls back with the granted data now, if it has arrived, and on every change. Returns a function that stops. */
    onData(listener) {
      listeners.add(listener)
      if (current !== undefined) listener(current)
      return () => { listeners.delete(listener) }
    },
  }) })
  if (parent !== window) post({ moyai: "plugin.ready", v: ${pluginProtocol} }, app)
}
`
}
