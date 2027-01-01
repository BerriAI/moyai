import React from "react"
import { ArrowLeft, ArrowRight, Code, Copy, Download, ExternalLink, FileText, Globe, List, Maximize2, Minimize2, PanelRightClose, Plus, RefreshCw, Share2, X } from "lucide-react"
import { IMAGE_EXTENSIONS, TEXT_EXTENSIONS, VIDEO_EXTENSIONS, type Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { defaultUrlTransform } from "react-markdown"
import { api } from "../v2-api"
import { tabHref, tabKey, previewAccessHref, previewAddress, relativeDocumentPath, type ArtifactTab } from "./artifactTabs"
import { frameSandbox, viewerDocument } from "./artifactPrint"
import { decodeBase64Text } from "./diff"
import { Markdown } from "./Markdown"
import { errorMessage } from "./ManagementUI"
import "./artifact-panel.css"

const PdfPreview = React.lazy(() => import("./PdfPreview"))

export function ArtifactPanel({ session, tabs, publications, active, expanded, onSelect, onRemove, onAdd, onExpand, onClose, onResume, resumeDisabled }: {
  session: Session; tabs: ArtifactTab[]; active: ArtifactTab; expanded: boolean; resumeDisabled: boolean
  publications: ArtifactTab[]
  onSelect: (tab: ArtifactTab) => void; onRemove: (tab: ArtifactTab) => void; onAdd?: () => void
  onExpand: () => void; onClose: () => void; onResume: (tab: ArtifactTab) => void
}) {
  const uid = React.useId()
  const selected = tabKey(active)
  const tabId = (tab: ArtifactTab) => uid + "-tab-" + encodeURIComponent(tabKey(tab))
  const panelId = (tab: ArtifactTab) => uid + "-panel-" + encodeURIComponent(tabKey(tab))
  const select = (tab: ArtifactTab) => { onSelect(tab); window.document.getElementById(tabId(tab))?.focus() }
  return <aside className="workspace-panel artifact-panel" aria-label="Session previews">
    <div className="workspace-toolbar artifact-bar">
      <div className="workspace-tabs artifact-tabs" role="tablist" aria-label="Open files and previews">
        {tabs.map((tab, index) => <div key={tabKey(tab)} className="artifact-tab" role="presentation">
          <button id={tabId(tab)} type="button" role="tab" aria-controls={panelId(tab)}
            aria-selected={tabKey(tab) === selected} tabIndex={tabKey(tab) === selected ? 0 : -1} title={tab.name}
            onKeyDown={event => {
              const next = event.key === "ArrowRight" ? (index + 1) % tabs.length
                : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
                : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : undefined
              if (next === undefined) return
              event.preventDefault()
              select(tabs[next])
            }}
            onClick={() => onSelect(tab)}>{tab.kind === "preview" ? <Globe size={14} aria-hidden /> : <FileText size={14} aria-hidden />}<span>{tab.name}</span></button>
          <button type="button" tabIndex={tabKey(tab) === selected ? 0 : -1} aria-label={`Close ${tab.name}`} onClick={() => {
            const next = tabKey(tab) === selected ? tabs[index + 1] ?? tabs[index - 1] : active
            onRemove(tab)
            requestAnimationFrame(() => {
              if (next) window.document.getElementById(tabId(next))?.focus()
              else window.document.querySelector<HTMLElement>('[aria-label="Workspace"] [role="tab"][aria-selected="true"]')?.focus()
            })
          }}><X size={13} /></button>
        </div>)}
      </div>
      {onAdd && <Control label="Open a file" onClick={onAdd}><Plus size={16} /></Control>}
      <span className="artifact-expand"><Control label={expanded ? "Show chat" : "Expand panel"} onClick={onExpand}>
        {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</Control></span>
      <Button type="button" size="sm" variant="ghost" aria-label="Collapse panel" title="Collapse panel" onClick={onClose}>
        <PanelRightClose size={16} /><span className="artifact-back-label">Back to chat</span>
      </Button>
    </div>
    {tabs.map(tab => <div key={tabKey(tab)} className="artifact-body" role="tabpanel" tabIndex={0}
      id={panelId(tab)} aria-labelledby={tabId(tab)} hidden={tabKey(tab) !== selected}>
      {tab.kind === "preview"
        ? <WebPreview session={session} tab={tab} onResume={() => onResume(tab)} resumeDisabled={resumeDisabled} />
        : <DocumentPreview session={session} tab={tab} publications={publications} onSelect={onSelect} />}
    </div>)}
  </aside>
}

function Control({ label, children, onClick, disabled, pressed }: {
  label: string; children: React.ReactNode; onClick?: () => void; disabled?: boolean; pressed?: boolean
}) {
  return <Button type="button" size="icon" variant="ghost" title={label} aria-label={label} disabled={disabled}
    aria-pressed={pressed} onClick={onClick}>{children}</Button>
}

function Share({ sessionId, tab }: { sessionId: string; tab: ArtifactTab }) {
  return <CopyControl label="Copy private link to this tab" success="Link copied" icon={<Share2 size={15} />}
    text={() => new URL(tabHref(sessionId, tab), window.location.origin).href} />
}

function CopyControl({ label, success, icon, text, disabled }: {
  label: string; success: string; icon: React.ReactNode; text: () => string; disabled?: boolean
}) {
  const [notice, setNotice] = React.useState("")
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined)
  React.useEffect(() => () => clearTimeout(timer.current), [])
  return <span className="artifact-copy">
    <Control label={label} disabled={disabled} onClick={() => {
      void Promise.resolve().then(() => navigator.clipboard.writeText(text())).then(() => success, () => "Couldn’t copy")
        .then(message => {
          clearTimeout(timer.current)
          setNotice(message)
          timer.current = setTimeout(() => setNotice(""), 2200)
        })
    }}>{icon}</Control>
    <span className="artifact-toast" role="status">{notice}</span>
  </span>
}

function VideoPreview({ src, name, onError }: { src: string; name: string; onError: () => void }) {
  const video = React.useRef<HTMLVideoElement>(null)
  // Open tabs stay mounted, so stop playback when the tab or the panel is hidden.
  React.useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) video.current?.pause() })
    observer.observe(video.current!)
    return () => observer.disconnect()
  }, [])
  return <video ref={video} className="artifact-image" src={src} controls preload="metadata" playsInline aria-label={name} onError={onError} />
}

function DocumentPreview({ session, tab, publications, onSelect }: {
  session: Session; tab: ArtifactTab; publications: ArtifactTab[]; onSelect: (tab: ArtifactTab) => void
}) {
  const markdown = /\.(md|markdown|mdx)$/i.test(tab.name)
  const html = /\.html?$/i.test(tab.name)
  const isWorkspace = tab.kind === "workspace"
  const image = IMAGE_EXTENSIONS.test(tab.name)
  const video = isWorkspace && VIDEO_EXTENSIONS.test(tab.name)
  const pdf = /\.pdf$/i.test(tab.name)
  const media = image || video || pdf
  const url = isWorkspace ? `/api/sessions/${session.id}/workspace/${image ? "image" : "media"}?${new URLSearchParams({ file: tab.id })}`
    : `/api/sessions/${session.id}/artifacts/${encodeURIComponent(tab.id)}`
  const [document, setDocument] = React.useState<{ text: string; truncated?: boolean } | null>()
  const [error, setError] = React.useState("")
  const [attempt, retry] = React.useReducer(at => at + 1, 0)
  const mediaKey = `${attempt}-${isWorkspace ? session.writerEpoch : ""}`
  const [raw, setRaw] = React.useState(false)
  const [outline, setOutline] = React.useState(false)
  const [wide, setWide] = React.useState(false)
  const content = React.useRef<HTMLDivElement>(null)
  const [headings, setHeadings] = React.useState<HTMLElement[]>([])
  const [currentHeading, setCurrentHeading] = React.useState("")
  const displayText = document && document.text.slice(0, 32_768).split("\n", 401).slice(0, 400).join("\n")
  const clipped = document && displayText?.length !== document.text.length
  const localFile = isWorkspace ? tab.id : tab.kind === "artifact" ? tab.path : undefined
  const artifactUrl = (id: string) => `/api/sessions/${session.id}/artifacts/${encodeURIComponent(id)}`
  const resolveReference = (href: string) => {
    const path = localFile && relativeDocumentPath(href, localFile)
    if (!path) return
    const attached = [...publications].reverse().find(item => item.kind === "artifact" && item.path === path)
    return attached ?? { kind: "workspace" as const, id: path, name: path.split("/").at(-1) ?? path }
  }
  React.useEffect(() => {
    setError("")
    setDocument(undefined)
    if (media || (!isWorkspace && !TEXT_EXTENSIONS.test(tab.name))) { setDocument(null); return }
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
  }, [isWorkspace, media, session.id, isWorkspace ? session.writerEpoch : null, isWorkspace ? session.sandboxId : null, tab.id, tab.name, url, attempt])
  React.useEffect(() => {
    setHeadings(Array.from(content.current?.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6") ?? []))
  }, [displayText, raw])
  const page = React.useMemo(() => html && document?.text ? viewerDocument(tab.name, document.text) : undefined, [html, document, tab.name])
  const download = !isWorkspace ? `${url}?download=1` : media ? url : undefined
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
      {markdown && <Control label="Toggle outline" disabled={!headings.length || raw} pressed={outline && !raw} onClick={() => setOutline(!outline)}><List size={16} /></Control>}
      <strong title={tab.name}>{tab.name}</strong>
      <CopyControl label={document?.truncated ? "Copy partial file contents" : "Copy file contents"} disabled={!document}
        success={document?.truncated ? "Partial contents copied" : "File copied"} text={() => document?.text ?? ""} icon={<Copy size={16} />} />
      {(markdown || html) && <Control label={`Show ${raw ? "rendered" : "raw"} ${html ? "HTML" : "Markdown"}`} pressed={raw} onClick={() => setRaw(!raw)}><Code size={16} /></Control>}
      {markdown && <Control label={wide ? "Use reading width" : "Use full width"} pressed={wide} onClick={() => setWide(!wide)}><Maximize2 size={15} /></Control>}
      {download && !error
        ? <a className="artifact-download" href={download} download={tab.name} aria-label="Download file" title="Download file"><Download size={16} /></a>
        : <Control label="Download file" disabled={!document || !!document.truncated} onClick={downloadText}><Download size={16} /></Control>}
      <Share sessionId={session.id} tab={tab} />
    </div>
    <div className={`artifact-document${wide ? " artifact-wide" : ""}`}>
      {outline && !raw && headings.length > 0 && <nav className="artifact-outline" aria-label="Document outline">
        {headings.map((heading, at) => <button key={heading.id || at} type="button"
          aria-current={currentHeading === heading.id ? "location" : undefined}
          style={{ paddingInlineStart: (Number(heading.tagName.slice(1)) - 1) * 8 }}
          onClick={() => { heading.scrollIntoView({ block: "start" }); setCurrentHeading(heading.id) }}>{heading.textContent}</button>)}
      </nav>}
      {page && !raw && !error ? <div className="artifact-page">
        {document?.truncated && <p className="workspace-note">Showing the first part of this file.</p>}
        <iframe title={tab.name} sandbox={frameSandbox} referrerPolicy="no-referrer" srcDoc={page} />
      </div> : pdf && !error ? <React.Suspense fallback={<p className="workspace-note" role="status">Loading file…</p>}>
        <PdfPreview key={mediaKey} url={url} name={tab.name} onError={() => setError("This PDF is unavailable.")} />
      </React.Suspense> : <div className="artifact-content" ref={content} onScroll={event => {
        const top = event.currentTarget.getBoundingClientRect().top
        setCurrentHeading(headings.filter(heading => heading.getBoundingClientRect().top <= top + 32).at(-1)?.id ?? headings[0]?.id ?? "")
      }} onClick={event => {
        if (!(event.target instanceof Element)) return
        const href = event.target.closest("a")?.getAttribute("href")
        if (href?.startsWith("#")) {
          event.preventDefault()
          try {
            const id = decodeURIComponent(href.slice(1))
            const heading = headings.find(item => item.id === "document-heading-" + id)
            if (heading) { heading.scrollIntoView({ block: "start" }); setCurrentHeading(heading.id) }
          } catch { /* Malformed fragment. */ }
          return
        }
        const next = href && resolveReference(href)
        if (!next) return
        event.preventDefault()
        onSelect(next)
      }}>
        {error ? <div className="workspace-error" role="alert">{error} <Button type="button" size="sm" variant="outline" onClick={retry}>Retry</Button></div>
          : image ? <img className="artifact-image" key={mediaKey} src={url} alt={tab.name} onError={() => setError("This image is unavailable.")} />
          : video ? <VideoPreview key={mediaKey} src={url} name={tab.name} onError={() => setError("This video is unavailable.")} />
          : document === undefined ? <p className="workspace-note" role="status">Loading file…</p>
          : !document ? <p className="workspace-note">No inline preview for this file.</p>
          : !document.text ? <p className="workspace-note">This file is empty.</p>
          : <>
            {(document.truncated || clipped) && <p className="workspace-note">Showing the first part of this file.</p>}
            {markdown && !raw ? <Markdown document text={displayText ?? ""} urlTransform={(href, attribute) => {
              const safe = defaultUrlTransform(href)
              if (attribute !== "src") return safe
              const next = resolveReference(safe)
              if (!next) return safe
              return next.kind === "artifact" ? artifactUrl(next.id)
                : `/api/sessions/${session.id}/workspace/image?${new URLSearchParams({ file: next.id })}`
            }} /> : <pre>{displayText}</pre>}
          </>}
      </div>}
    </div>
  </>
}

function WebPreview({ session, tab, onResume, resumeDisabled }: {
  session: Session; tab: Extract<ArtifactTab, { kind: "preview" }>; onResume: () => void; resumeDisabled: boolean
}) {
  const [source, setSource] = React.useState<string>()
  const [origin, setOrigin] = React.useState<string>()
  const [error, setError] = React.useState("")
  const [stopped, setStopped] = React.useState(!session.sandboxId)
  const [loading, setLoading] = React.useState(false)
  const frame = React.useRef<HTMLIFrameElement>(null)
  const [size, setSize] = React.useState("desktop")
  const [address, setAddress] = React.useState("/")
  const [history, setHistory] = React.useState({ items: ["/"], at: 0 })
  const [selectedPort, setSelectedPort] = React.useState<number>()
  const ports = tab.ports ?? []
  const port = selectedPort !== undefined && ports.includes(selectedPort) ? selectedPort : undefined
  const [reload, setReload] = React.useState(0)
  const destination = history.items[history.at]
  React.useEffect(() => {
    const handle = (event: MessageEvent) => {
      if (event.origin === origin && event.source === frame.current?.contentWindow && event.data === "moyai-preview-stopped") {
        setStopped(true)
        setLoading(false)
      }
    }
    window.addEventListener("message", handle)
    return () => window.removeEventListener("message", handle)
  }, [origin])
  React.useEffect(() => {
    const controller = new AbortController()
    setError("")
    if (!session.sandboxId) { setStopped(true); setSource(undefined); return }
    setStopped(false)
    setLoading(true)
    const query = new URLSearchParams({ path: destination })
    if (port !== undefined) query.set("port", String(port))
    void api.previewAccess(session.id, tab.id, query, controller.signal).then(access => {
      if (controller.signal.aborted) return
      if (access.stopped) { setStopped(true); setSource(undefined); return }
      setOrigin(access.origin)
      setSource(access.url)
    }).catch(err => {
      if (!controller.signal.aborted) { setError(errorMessage(err)); setLoading(false) }
    })
    return () => controller.abort()
  }, [session.id, session.sandboxId, session.writerEpoch, tab.id, tab.port, port, destination, reload])
  const step = (delta: number) => {
    const at = history.at + delta
    if (history.items[at]) { setHistory({ ...history, at }); setAddress(history.items[at]) }
  }
  const retry = () => setReload(value => value + 1)
  return <>
    <form className="workspace-toolbar artifact-controls preview-controls" onSubmit={event => {
      event.preventDefault()
      const target = origin && previewAddress(address, origin)
      if (!target) { setAddress(destination); return }
      const url = new URL(target)
      const path = url.pathname + url.search + url.hash
      setError("")
      setAddress(path)
      if (path === destination) retry()
      else setHistory(current => ({ items: [...current.items.slice(0, current.at + 1), path], at: current.at + 1 }))
    }}>
      <Control label="Back" disabled={history.at <= 0} onClick={() => step(-1)}><ArrowLeft size={15} /></Control>
      <Control label="Forward" disabled={history.at + 1 >= history.items.length} onClick={() => step(1)}><ArrowRight size={15} /></Control>
      <Control label="Reload preview" disabled={!session.sandboxId || loading} onClick={retry}><RefreshCw size={15} /></Control>
      <input aria-label="Preview address" title={origin && origin + destination} value={address} disabled={!origin || stopped} onChange={event => setAddress(event.target.value)} />
      {ports.length > 1 && <select aria-label="Preview port" disabled={stopped} value={port ?? ""} onChange={event => {
        setSelectedPort(event.target.value ? Number(event.target.value) : undefined)
        setAddress("/")
        setHistory({ items: ["/"], at: 0 })
      }}>
        <option value="">{tab.port} (main)</option>
        {ports.filter(value => value !== tab.port).map(value => <option key={value} value={value}>{value}</option>)}
      </select>}
      <select aria-label="Device size" disabled={stopped} value={size} onChange={event => setSize(event.target.value)}>
        <option value="desktop">Desktop</option><option value="tablet">Tablet</option><option value="mobile">Mobile</option>
      </select>
      {origin && !stopped && <a className="artifact-download" href={previewAccessHref(session.id, tab.id, destination, port)} target="_blank" rel="noreferrer"
        aria-label="Open preview in new tab" title="Open preview in new tab"><ExternalLink size={16} /></a>}
      <Share sessionId={session.id} tab={tab} />
    </form>
    {stopped ? <div className="preview-stopped"><Globe size={24} aria-hidden /><p>Preview stopped — app not running.</p>
      <span>Ask the agent to restart {tab.name}.</span>
      <Button type="button" variant="outline" disabled={resumeDisabled} onClick={onResume}>{resumeDisabled ? "Resuming…" : "Resume preview"}</Button></div>
      : error ? <div className="workspace-error" role="alert">{error} <Button type="button" size="sm" variant="outline" onClick={retry}>Retry</Button></div>
      : source ? <div className={`preview-frame preview-${size}`}><iframe ref={frame} title={tab.name} src={source}
        onLoad={() => setLoading(false)} sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-downloads" referrerPolicy="no-referrer" />
        {loading && <p className="workspace-note preview-loading" role="status">Opening preview…</p>}</div>
      : <p className="workspace-note" role="status">Opening preview…</p>}
  </>
}
