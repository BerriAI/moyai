// A third-party web plugin runs in a frame that shares nothing with Moyai: a page served from the plugin's
// own origin, sandboxed to an opaque one, with no cookies or storage, no network, and only the data its
// manifest asked for and an admin approved. docs/plugin-security.md is the standard this follows.
import { pluginProtocol, type Session } from "@moyai/shared"

// The policy and SDK the plugin origin serves live in @moyai/shared, where the server can reach them too.
export { pluginContentPolicy, pluginFrameSdk, pluginPageHeaders, pluginProtocol } from "@moyai/shared"

/** Scripts only. Never `allow-same-origin`: with it the frame would be Moyai's origin and could read the session. */
export const pluginFrameSandbox = "allow-scripts"

/**
 * The manifest permissions that give a framed plugin data. A name that is not listed here grants nothing,
 * so there is no permission that could hand over a credential, a cookie or another session.
 */
export const pluginDataPermissions = ["session.read.meta"] as const
export type PluginDataPermission = typeof pluginDataPermissions[number]

export interface PluginData {
  /** The open session, with `session.read.meta`. */
  session?: { id: string; title: string; status: Session["status"]; harness: string; model: string }
}

/** What the session must provide. Anything else on it, such as the sandbox endpoint, cannot reach a plugin. */
export type PluginSession = Pick<Session, "id" | "title" | "status" | "harnessId" | "modelId">

// Each permission copies named fields. Nothing is passed through whole, so a new field on the session stays private.
const read: Record<PluginDataPermission, (session: PluginSession) => PluginData> = {
  "session.read.meta": session => ({
    session: { id: session.id, title: session.title, status: session.status, harness: session.harnessId, model: session.modelId },
  }),
}

/** The data permissions a plugin holds: those its manifest asked for that an admin also approved. */
export function grantedPermissions(requested: readonly string[], approved: readonly string[]): PluginDataPermission[] {
  return pluginDataPermissions.filter(permission => requested.includes(permission) && approved.includes(permission))
}

/** The data for the granted permissions, and nothing else. */
export function pluginData(permissions: readonly PluginDataPermission[], session: PluginSession): PluginData {
  return Object.assign({}, ...permissions.map(permission => read[permission](session)))
}

/** Frame to app, on the window: the frame is loaded and wants its channel. Carries no data. */
export interface PluginReady { moyai: "plugin.ready"; v: typeof pluginProtocol }
/** App to frame, on the window: here is your channel. Carries a MessagePort and no data. */
export interface PluginConnect { moyai: "plugin.connect"; v: typeof pluginProtocol }
/** App to frame, on the channel: the granted data, sent on connect and again whenever it changes. */
export interface PluginDataMessage { type: "data"; data: PluginData }

/** Exactly the ready message: a different version or any extra field is dropped. */
export function isPluginReady(value: unknown): value is PluginReady {
  if (typeof value !== "object" || value === null) return false
  const message = value as Record<string, unknown>
  return Object.keys(message).length === 2 && message.moyai === "plugin.ready" && message.v === pluginProtocol
}

/** A plugin page's address, or nothing when it is not an https page on an origin of its own. Plain http is for a local plugin host only. */
export function pluginFrameUrl(entry: string, appOrigin: string) {
  let url: URL
  try { url = new URL(entry) } catch { return undefined }
  // Plugin files are never served from the app's origin, where a page opened in a tab would run as the app.
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)
  if ((url.protocol !== "https:" && !local) || url.origin === appOrigin || url.username || url.password) return undefined
  return url.href
}

type Listen = Pick<Window, "addEventListener" | "removeEventListener">

/**
 * The app's end of one plugin frame. It answers only the frame it was given, only while that frame has the
 * opaque origin the sandbox gives it, and only once, so a page the frame opens after that gets no channel.
 * Call `send` with new data, `loaded` when the frame fires load, and `close` when the frame goes away.
 *
 * The app cannot tell two documents in a cross-origin frame apart, so a plugin page that sends its frame
 * elsewhere before asking hands the one channel to that page. What bounds this is the app page's `frame-src`:
 * only the plugin origin can load in the frame, and every page there carries `pluginContentPolicy`.
 */
export function connectPluginFrame(frame: () => Window | null | undefined, initial: PluginData, host: Listen = window) {
  let data = initial
  let port: MessagePort | undefined
  let answered = false
  let loads = 0
  const listener = (event: MessageEvent) => {
    const target = frame()
    // A sandboxed frame without allow-same-origin always reports the origin "null", so the source is what names it.
    if (answered || !target || event.source !== target || event.origin !== "null" || !isPluginReady(event.data)) return
    answered = true
    const channel = new MessageChannel()
    port = channel.port1
    // The contract has no message from the frame on this port. Read and drop whatever arrives, so it cannot pile up.
    port.onmessage = () => {}
    // An opaque origin cannot be named as the target. This message carries only the port.
    target.postMessage({ moyai: "plugin.connect", v: pluginProtocol } satisfies PluginConnect, "*", [channel.port2])
    port.postMessage({ type: "data", data } satisfies PluginDataMessage)
  }
  const close = () => {
    host.removeEventListener("message", listener as EventListener)
    port?.close()
    port = undefined
  }
  host.addEventListener("message", listener as EventListener)
  return {
    send(next: PluginData) {
      data = next
      port?.postMessage({ type: "data", data } satisfies PluginDataMessage)
    },
    /**
     * A page that has its channel fires load once, when it finishes loading. A second load after that means the
     * frame went somewhere else. Loads before the channel, such as the frame's first blank page, do not count.
     */
    loaded() {
      if (answered && loads++) close()
    },
    close,
  }
}
