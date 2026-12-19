import React from "react"
import { ArrowLeft, ArrowRight, Code, Copy, Download, ExternalLink, FileText, Globe, List, Maximize2, Minimize2, PanelRightClose, Plus, RefreshCw, Share2, X } from "lucide-react"
import { IMAGE_EXTENSIONS, TEXT_EXTENSIONS, type Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { defaultUrlTransform } from "react-markdown"
import { api } from "../v2-api"
import { tabHref, tabKey, previewAddress, relativeDocumentPath, type ArtifactTab } from "./artifactTabs"
import { decodeBase64Text } from "./diff"
import { Markdown } from "./Markdown"
import { errorMessage } from "./ManagementUI"
import "./artifact-panel.css"

export function ArtifactPanel({ session, tabs, publications, active, expanded, onSelect, onRemove, onAdd, onExpand, onClose, onResume }: {
  session: Session; tabs: ArtifactTab[]; active: ArtifactTab; expanded: boolean
  publications: ArtifactTab[]
  onSelect: (tab: ArtifactTab) => void; onRemove: (tab: ArtifactTab) => void; onAdd: () => void
  onExpand: () => void; onClose: () => void; onResume: (tab: ArtifactTab) => void
}) {
  return <aside className="workspace-panel artifact-panel" aria-label="Session previews">
    <div className="workspace-toolbar artifact-bar">
      <div className="workspace-tabs artifact-tabs" role="tablist" aria-label="Open files and previews">
        {tabs.map(tab => <div key={tabKey(tab)} className="artifact-tab">
          <button type="button" role="tab" aria-selected={tabKey(tab) === tabKey(active)} title={tab.name}
            onClick={() => onSelect(tab)}>{tab.kind === "preview" ? <Globe size={14} aria-hidden /> : <FileText size={14} aria-hidden />}<span>{tab.name}</span></button>
          <button type="button" aria-label={`Close ${tab.name}`} onClick={() => onRemove(tab)}><X size={13} /></button>
        </div>)}
      </div>
      <Control label="Open a file" onClick={onAdd}><Plus size={16} /></Control>
      <Control label={expanded ? "Show chat" : "Expand panel"} onClick={onExpand}>{expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</Control>
      <Control label="Collapse panel" onClick={onClose}><PanelRightClose size={16} /></Control>
    </div>
    <div key={tabKey(active)} className="artifact-body" role="tabpanel" aria-label={active.name}>
      {active.kind === "preview"
        ? <WebPreview session={session} tab={active} onResume={() => onResume(active)} />
        : <DocumentPreview session={session} tab={active} publications={publications} onSelect={onSelect} />}
    </div>
  </aside>
}

function Control({ label, children, onClick, disabled, pressed }: {
  label: string; children: React.ReactNode; onClick?: () => void; disabled?: boolean; pressed?: boolean
}) {
  return <Button type="button" size="icon" variant="ghost" title={label} aria-label={label} disabled={disabled}
    aria-pressed={pressed} onClick={onClick}>{children}</Button>
}

function Share({ sessionId, tab }: { sessionId: string; tab: ArtifactTab }) {
  const [copied, setCopied] = React.useState(false)
  return <Control label={copied ? "Link copied" : "Copy link to this tab"} onClick={() => {
    void navigator.clipboard.writeText(new URL(tabHref(sessionId, tab), window.location.origin).href).then(() => setCopied(true)).catch(() => undefined)
  }}><Share2 size={15} /></Control>
}

function DocumentPreview({ session, tab, publications, onSelect }: {
  session: Session; tab: ArtifactTab; publications: ArtifactTab[]; onSelect: (tab: ArtifactTab) => void
}) {
  const markdown = /\.(md|markdown|mdx)$/i.test(tab.name)
  const isWorkspace = tab.kind === "workspace"
  const url = `/api/sessions/${session.id}/artifacts/${encodeURIComponent(tab.id)}`
  const image = !isWorkspace && IMAGE_EXTENSIONS.test(tab.name)
  const [document, setDocument] = React.useState<{ text: string; truncated?: boolean } | null>()
  const [error, setError] = React.useState("")
  const [raw, setRaw] = React.useState(false)
  const [outline, setOutline] = React.useState(false)
  const [wide, setWide] = React.useState(false)
  const content = React.useRef<HTMLDivElement>(null)
  const [headings, setHeadings] = React.useState<HTMLElement[]>([])
  const localFile = isWorkspace ? tab.id : tab.kind === "artifact" ? tab.path : undefined
  const artifactUrl = (id: string) => `/api/sessions/${session.id}/artifacts/${encodeURIComponent(id)}`
  const resolveReference = (href: string) => {
    const path = localFile && relativeDocumentPath(href, localFile)
    if (!path) return
    const attached = [...publications].reverse().find(item => item.kind === "artifact" && item.path === path)
    return attached ?? { kind: "workspace" as const, id: path, name: path.split("/").at(-1) ?? path }
  }
  React.useEffect(() => {
    if (!isWorkspace && (image || !TEXT_EXTENSIONS.test(tab.name))) { setDocument(null); return }
    const controller = new AbortController()
    const read = isWorkspace
      ? api.workspaceFile(session.id, tab.id, controller.signal).then(file => file.binary ? null : { text: decodeBase64Text(file.content), truncated: file.truncated })
      : fetch(url, { signal: controller.signal }).then(async response => {
        if (!response.ok) throw new Error("This attachment is unavailable.")
        return { text: await response.text() }
      })
    void read.then(value => { if (!controller.signal.aborted) { setDocument(value); setError("") } })
      .catch(err => { if (!controller.signal.aborted) { setDocument(undefined); setError(errorMessage(err)) } })
    return () => controller.abort()
  }, [isWorkspace, image, session.id, session.writerEpoch, session.sandboxId, tab.id, tab.name, url])
  React.useEffect(() => {
    setHeadings(Array.from(content.current?.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6") ?? []))
  }, [document, raw])
  const download = isWorkspace ? undefined : `${url}?download=1`
  const downloadText = () => {
    if (!document) return
    const blob = URL.createObjectURL(new Blob([document.text], { type: "text/plain" }))
    const link = window.document.createElement("a")
    link.href = blob
    link.download = tab.name
    link.click()
    setTimeout(() => URL.revokeObjectURL(blob), 1000)
  }
  return <>
    <div className="workspace-toolbar artifact-controls">
      {markdown && <Control label="Toggle outline" pressed={outline} onClick={() => setOutline(!outline)}><List size={16} /></Control>}
      <strong title={tab.name}>{tab.name}</strong>
      <Control label="Copy file contents" disabled={!document} onClick={() => { if (document) void navigator.clipboard.writeText(document.text).catch(() => undefined) }}><Copy size={16} /></Control>
      {markdown && <Control label={raw ? "Show rendered Markdown" : "Show raw Markdown"} pressed={raw} onClick={() => setRaw(!raw)}><Code size={16} /></Control>}
      {markdown && <Control label={wide ? "Use reading width" : "Use full width"} pressed={wide} onClick={() => setWide(!wide)}><Maximize2 size={15} /></Control>}
      {download
        ? <a className="artifact-download" href={download} download={tab.name} aria-label="Download file" title="Download file"><Download size={16} /></a>
        : <Control label="Download file" disabled={!document || !!document.truncated} onClick={downloadText}><Download size={16} /></Control>}
      <Share sessionId={session.id} tab={tab} />
    </div>
    <div className={`artifact-document${wide ? " artifact-wide" : ""}`}>
      {outline && !raw && headings.length > 0 && <nav className="artifact-outline" aria-label="Document outline">
        {headings.map((heading, at) => <button key={at} type="button" onClick={() => heading.scrollIntoView({ block: "start" })}>{heading.textContent}</button>)}
      </nav>}
      <div className="artifact-content" ref={content} onClick={event => {
        if (!(event.target instanceof Element)) return
        const href = event.target.closest("a")?.getAttribute("href")
        const next = href && resolveReference(href)
        if (!next) return
        event.preventDefault()
        onSelect(next)
      }}>
        {error ? <p className="workspace-error" role="alert">{error}</p>
          : image ? <img className="artifact-image" src={url} alt={tab.name} />
          : document === undefined ? <p className="workspace-note" role="status">Loading file…</p>
          : !document ? <p className="workspace-note">No inline preview for this file.</p>
          : <>
            {document.truncated && <p className="workspace-note">Showing the first part of this file.</p>}
            {markdown && !raw ? <Markdown text={document.text} urlTransform={(href, attribute) => {
              const safe = defaultUrlTransform(href)
              if (attribute !== "src") return safe
              const next = resolveReference(safe)
              if (!next) return safe
              return next.kind === "artifact" ? artifactUrl(next.id)
                : `/api/sessions/${session.id}/workspace/image?${new URLSearchParams({ file: next.id })}`
            }} /> : <pre>{document.text}</pre>}
          </>}
      </div>
    </div>
  </>
}

function WebPreview({ session, tab, onResume }: { session: Session; tab: ArtifactTab; onResume: () => void }) {
  const [source, setSource] = React.useState<string>()
  const [origin, setOrigin] = React.useState<string>()
  const [error, setError] = React.useState("")
  const [stopped, setStopped] = React.useState(!session.sandboxId)
  const [size, setSize] = React.useState("desktop")
  const [address, setAddress] = React.useState("")
  const [history, setHistory] = React.useState({ items: [] as string[], at: 0 })
  const [reload, setReload] = React.useState(0)
  React.useEffect(() => {
    const controller = new AbortController()
    setError("")
    if (!session.sandboxId) { setStopped(true); setSource(undefined); return }
    setStopped(false)
    setSource(undefined)
    void api.previewAccess(session.id, tab.id, controller.signal).then(access => {
      if (controller.signal.aborted) return
      if (access.stopped) { setStopped(true); return }
      setOrigin(access.origin)
      setAddress(access.origin + "/")
      setHistory({ items: [access.origin + "/"], at: 0 })
      setSource(access.url)
    }).catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)) })
    return () => controller.abort()
  }, [session.id, session.sandboxId, session.writerEpoch, tab.id, reload])
  const visit = (url: string) => { setAddress(url); setSource(url) }
  const step = (delta: number) => {
    const at = history.at + delta
    if (history.items[at]) { setHistory({ ...history, at }); visit(history.items[at]) }
  }
  return <>
    <form className="workspace-toolbar artifact-controls preview-controls" onSubmit={event => {
      event.preventDefault()
      const destination = origin && previewAddress(address, origin)
      if (!destination) { setError("Enter an address on this preview’s host."); return }
      setError("")
      setHistory(current => ({ items: [...current.items.slice(0, current.at + 1), destination], at: current.at + 1 }))
      visit(destination)
    }}>
      <Control label="Back" disabled={history.at <= 0} onClick={() => step(-1)}><ArrowLeft size={15} /></Control>
      <Control label="Forward" disabled={history.at + 1 >= history.items.length} onClick={() => step(1)}><ArrowRight size={15} /></Control>
      <Control label="Reload preview" disabled={stopped} onClick={() => setReload(value => value + 1)}><RefreshCw size={15} /></Control>
      <input aria-label="Preview address" value={address} disabled={!origin || stopped} onChange={event => setAddress(event.target.value)} />
      <select aria-label="Device size" value={size} onChange={event => setSize(event.target.value)}>
        <option value="desktop">Desktop</option><option value="tablet">Tablet</option><option value="mobile">Mobile</option>
      </select>
      {origin && !stopped && <a className="artifact-download" href={history.items[history.at] ?? origin} target="_blank" rel="noreferrer"
        aria-label="Open preview in new tab" title="Open preview in new tab"><ExternalLink size={16} /></a>}
      <Share sessionId={session.id} tab={tab} />
    </form>
    {stopped ? <div className="preview-stopped"><Globe size={24} aria-hidden /><p>Preview stopped — app not running.</p>
      <span>Ask the agent to restart {tab.name}.</span>
      <Button type="button" variant="outline" onClick={onResume}>Resume preview</Button></div>
      : error ? <p className="workspace-error" role="alert">{error}</p>
      : source ? <div className={`preview-frame preview-${size}`}><iframe title={tab.name} src={source}
        sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-downloads" referrerPolicy="no-referrer" /></div>
      : <p className="workspace-note" role="status">Opening preview…</p>}
  </>
}
