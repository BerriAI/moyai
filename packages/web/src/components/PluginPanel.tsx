import React from "react"
import { PanelRight, ShieldCheck, X } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import {
  connectPluginFrame, grantedPermissions, pluginData, pluginFrameSandbox, pluginFrameUrl, type PluginDataPermission,
} from "../pluginFrame"
import { api } from "../v2-api"
import { sessionSidePanel, type SessionSidePanelProps } from "./sessionSidePanel"

/** A third-party panel for the `session.sidePanel` slot, as the plugin loader describes it. */
export interface FramedPanel {
  /** The plugin's name in its manifest. */
  plugin: string
  id: string
  title: string
  /** The panel's page on the plugin's own origin. Never the app's origin. */
  entry: string
  /** The permissions the manifest asks for. */
  requested: readonly string[]
  /** The permissions an admin approved for this plugin. */
  approved: readonly string[]
}

const reads: Record<PluginDataPermission, string> = {
  "session.read.meta": "this session’s ID, title, status, harness and model",
}

/** One sentence on what the plugin can read, for the people using it. */
export function accessSummary(permissions: readonly PluginDataPermission[]) {
  return permissions.length
    ? `It can read ${new Intl.ListFormat("en", { type: "conjunction" }).format(permissions.map(permission => reads[permission]))}, and nothing else.`
    : "It cannot read anything from this session."
}

/** A plugin's panel in a sandboxed frame. It gets the data its manifest asked for and an admin approved, and nothing else. */
export function PluginPanel({ panel, session, expanded, onExpand, onClose }:
  Pick<SessionSidePanelProps, "session" | "expanded" | "onExpand" | "onClose"> & { panel: FramedPanel }) {
  const frame = React.useRef<HTMLIFrameElement>(null)
  const channel = React.useRef<ReturnType<typeof connectPluginFrame>>(null)
  const page = pluginFrameUrl(panel.entry, location.origin)
  const permissions = grantedPermissions(panel.requested, panel.approved)
  const data = JSON.stringify(pluginData(permissions, session))
  // Listen before the frame can load, so its first message is never missed.
  React.useLayoutEffect(() => {
    if (page === undefined) return
    const connection = connectPluginFrame(() => frame.current?.contentWindow, JSON.parse(data))
    channel.current = connection
    return () => {
      connection.close()
      channel.current = null
    }
  }, [page])
  // A change in the granted data goes to the frame that is already open.
  React.useEffect(() => { channel.current?.send(JSON.parse(data)) }, [data])
  const name = panel.title.toLowerCase()
  return (
    <aside className="workspace-panel plugin-panel" aria-label={panel.title}>
      <div className="workspace-toolbar plugin-panel-toolbar">
        <span className="plugin-panel-title">{panel.title}</span>
        <span className="plugin-panel-sandboxed" title={`${panel.plugin} runs in a sandboxed frame. ${accessSummary(permissions)}`}>
          <ShieldCheck size={13} aria-hidden /> Sandboxed
        </span>
        <Button size="icon" variant="ghost" title={expanded ? "Show chat" : `Expand ${name}`} className="workspace-expand"
          aria-label={expanded ? "Show chat" : `Expand ${name}`} onClick={() => onExpand(!expanded)}><PanelRight /></Button>
        <Button size="icon" variant="ghost" aria-label={`Close ${name}`} title={`Close ${name}`} onClick={onClose}><X /></Button>
      </div>
      {page !== undefined
        ? <iframe key={page} ref={frame} className="plugin-frame" title={panel.title} sandbox={pluginFrameSandbox}
            referrerPolicy="no-referrer" allow="" src={page} onLoad={() => channel.current?.loaded()} />
        : <p className="plugin-panel-state" role="alert">This plugin’s panel is not served from a plugin address, so Moyai did not open it.</p>}
    </aside>
  )
}

/**
 * Puts a third-party panel in the `session.sidePanel` slot, drawn in the sandboxed frame.
 * Returns a function that removes it.
 */
export function registerFramedPanel(panel: FramedPanel) {
  return sessionSidePanel.register({
    id: `plugin:${panel.plugin}:${panel.id}`,
    title: panel.title,
    available: () => true,
    Panel: props => <PluginPanel {...props} panel={panel} />,
  })
}

const text = (value: unknown) => typeof value === "string" ? value : ""
const names = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []

async function readPanels(signal?: AbortSignal): Promise<FramedPanel[]> {
  const body = await api.pluginPanels(signal)
  return (Array.isArray(body.panels) ? body.panels as Record<string, unknown>[] : []).map(panel => ({
    plugin: text(panel.plugin), id: text(panel.id), title: text(panel.title), entry: text(panel.entry),
    requested: names(panel.requested), approved: names(panel.approved),
  })).filter(panel => panel.plugin && panel.id && panel.title && panel.entry)
}

/**
 * Puts every panel the server lists on the `session.sidePanel` slot while the caller is mounted. The server
 * lists only panels of plugins an admin approved, and none at all without a plugin domain. If the list
 * cannot be read, nothing is registered.
 */
export function usePluginPanels() {
  // Read again every time the window gets focus, whatever the app's default: an approval an admin took back, for
  // the slot or for one kind of data, must not outlive the next look at an open tab.
  const panels = useQuery({
    queryKey: ["plugin-panels"], queryFn: ({ signal }) => readPanels(signal), staleTime: 60 * 1000, retry: false, refetchOnWindowFocus: "always",
  })
  const holds = React.useRef(new Map<string, () => void>())
  React.useEffect(() => {
    // A read that failed says nothing about what is approved now, so nothing stays on the strength of an older one.
    const listed = new Map((panels.isError ? [] : panels.data ?? []).map(panel => [JSON.stringify(panel), panel]))
    // A panel whose listing is unchanged keeps its registration, and so its frame and whatever is in it. One that
    // left, or whose listing changed, goes first, so the changed one can take its place under the same id.
    for (const [key, release] of holds.current) {
      if (listed.has(key)) continue
      release()
      holds.current.delete(key)
    }
    for (const [key, panel] of listed) if (!holds.current.has(key)) holds.current.set(key, hold(panel))
  }, [panels.data, panels.isError])
  React.useEffect(() => () => {
    for (const release of holds.current.values()) release()
    holds.current.clear()
  }, [])
}

// More than one caller can be mounted at once. A panel stays on the slot until the last of them lets go.
const held = new Map<string, { count: number; remove: () => void }>()
function hold(panel: FramedPanel) {
  const key = JSON.stringify(panel)
  const entry = held.get(key) ?? { count: 0, remove: registerFramedPanel(panel) }
  entry.count++
  held.set(key, entry)
  return () => {
    if (--entry.count) return
    held.delete(key)
    entry.remove()
  }
}
