import React from "react"
import { api } from "../v2-api"
import { ArrowLeft, ArrowUpRight, Check, ChevronLeft, ChevronRight, FileDown, FileText, Link, RefreshCw, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ErrorNotice, Field, ManagementDialog, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import { Markdown } from "./Markdown"
import { hasStaticMarkup } from "./artifactPreview"
import { frameSandbox, policy, printMarkdown, printViewer, printableMarkup, viewerHead } from "./artifactPrint"
import "./artifacts.css"

type Item = { artifact_id: string; title: string; updated_at: string | null; visibility: string; can_edit: boolean }
type Page = Item & {
  source: { format: "html" | "markdown"; content: string }
  team_id?: string; organization_id?: string; max_audience?: string; allow_sharing_with_everyone?: boolean
  shared_with: { user_id: string }[]
}
type Library = { artifacts: Item[]; next_offset: number | null }

export function ArtifactLibrary({ id, query, open, search }: {
  id: string | null; query: string; open: (id: string | null) => void; search: (query: string) => void
}) {
  return id ? <ArtifactViewer key={id} id={id} close={() => open(null)} /> :
    <div className="management-panel"><div className="panel-content">
      <PanelHeader title="Artifacts" />
      <SearchField placeholder="Search artifacts" value={query} onChange={search} />
      <LibraryResults key={query} query={query} open={open} />
    </div></div>
}

function HtmlCover({ page, width }: { page: Page; width: number }) {
  const showable = React.useMemo(() => hasStaticMarkup(document, page.source.content), [page])
  if (!showable) return <div className="artifact-cover-title">{page.title}</div>
  return <iframe title={page.title} sandbox="" referrerPolicy="no-referrer" tabIndex={-1}
    srcDoc={policy + page.source.content} style={{ transform: `scale(${width / 960})` }} />
}

type CoverProps = { item: Item; cache: Map<string, Page> }

function ArtifactCover({ item, cache }: CoverProps) {
  const cover = React.useRef<HTMLDivElement>(null)
  const [visible, setVisible] = React.useState(false)
  const [width, setWidth] = React.useState(0)
  React.useEffect(() => {
    const element = cover.current
    if (!element) return
    const size = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    const viewport = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting))
    size.observe(element)
    viewport.observe(element)
    return () => { size.disconnect(); viewport.disconnect() }
  }, [])
  return <div className="artifact-cover" ref={cover} aria-hidden="true" inert>
    {visible && <VisiblePreview key={item.updated_at} item={item} cache={cache} width={width} />}
  </div>
}

// Visible cards own their pages. Only offscreen pages count toward the cache limit.
function VisiblePreview({ item, cache, width }: CoverProps & { width: number }) {
  const key = item.artifact_id + "@" + item.updated_at
  const [page, setPage] = React.useState<Page | null | undefined>(() => cache.get(key))
  React.useEffect(() => {
    if (page === null) return
    if (page) {
      cache.delete(key)
      return () => {
        cache.set(key, page)
        if (cache.size > 24) cache.delete(cache.keys().next().value!)
      }
    }
    const ctl = new AbortController()
    api.artifact<Page>("/" + encodeURIComponent(item.artifact_id), { signal: ctl.signal }).then(result => {
      if (!ctl.signal.aborted) setPage(result)
    }, () => { if (!ctl.signal.aborted) setPage(null) })
    return () => ctl.abort()
  }, [cache, key, item.artifact_id, page])
  if (page === null) return <div className="artifact-cover-placeholder"><FileText size={24} /></div>
  return page ? <PageCover page={page} width={width} /> : null
}

function PageCover({ page, width }: { page: Page; width: number }) {
  if (page.source.format === "html") return <HtmlCover page={page} width={width} />
  return <div className="artifact-cover-paper"><article className="artifact-cover-sheet">
    <Markdown text={page.source.content.slice(0, 2400)} urlTransform={artifactUrl} />
  </article></div>
}

/** A page shown in the conversation. It loads once scrolled into view and opens the full viewer. */
export function InlineArtifact({ id, selected, open }: { id: string; selected: boolean; open: () => void }) {
  const cover = React.useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = React.useState(false)
  const [width, setWidth] = React.useState(0)
  const [page, setPage] = React.useState<Page | null>()
  React.useEffect(() => {
    const element = cover.current
    if (!element) return
    const size = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    const viewport = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) setVisible(true) })
    size.observe(element)
    viewport.observe(element)
    return () => { size.disconnect(); viewport.disconnect() }
  }, [])
  React.useEffect(() => {
    if (!visible) return
    const ctl = new AbortController()
    api.artifact<Page>("/" + encodeURIComponent(id), { signal: ctl.signal }).then(result => {
      if (!ctl.signal.aborted) setPage(result)
    }, () => { if (!ctl.signal.aborted) setPage(null) })
    return () => ctl.abort()
  }, [id, visible])
  const title = page?.title || "Artifact"
  return <div className="inline-artifact" data-selected={selected || undefined}>
    {page !== null && <span className="artifact-cover" ref={cover} aria-hidden="true" inert>
      {page && width > 0 && <PageCover page={page} width={width} />}
    </span>}
    <button type="button" aria-label={`Open artifact: ${title}`} aria-expanded={selected} onClick={open}>
      <FileText size={15} aria-hidden /><strong>{title}</strong>
      <small>{page === null ? "Preview unavailable" : page ? "Open" : "Loading…"}</small>
    </button>
  </div>
}

function LibraryResults({ query, open }: { query: string; open: (id: string) => void }) {
  const [cache] = React.useState(() => new Map<string, Page>())
  const [rows, setRows] = React.useState<Item[]>([])
  const [next, setNext] = React.useState<number | null>(null)
  const [offset, setOffset] = React.useState(0)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [attempt, retry] = React.useReducer(n => n + 1, 0)
  React.useEffect(() => {
    const ctl = new AbortController()
    setError("")
    setLoading(true)
    const timer = window.setTimeout(async () => {
      try {
        const data = await api.artifact<Library>("?" + new URLSearchParams({ search: query, offset: String(offset) }), { signal: ctl.signal })
        if (ctl.signal.aborted) return
        setRows(old => [...new Map([...old, ...data.artifacts].map(item => [item.artifact_id, item])).values()])
        setNext(data.next_offset)
      } catch (e) { if (!ctl.signal.aborted) setError(errorMessage(e)) }
      finally { if (!ctl.signal.aborted) setLoading(false) }
    }, query && !offset ? 180 : 0)
    return () => { clearTimeout(timer); ctl.abort() }
  }, [query, offset, attempt])
  return <section aria-label="Saved artifacts">
    <div className="artifact-grid">
      {rows.map(item => <button key={item.artifact_id} className="artifact-card" onClick={() => open(item.artifact_id)}>
        <ArtifactCover item={item} cache={cache} />
        <span className="artifact-card-caption"><strong>{item.title}</strong>
          <small>{item.visibility}{item.updated_at && " · " + new Date(item.updated_at).toLocaleDateString()}</small>
        </span>
      </button>)}
    </div>
    {loading ? <p role="status">Loading artifacts…</p> : error ? <ErrorNotice>{error} <Button variant="ghost" onClick={retry}>Retry</Button></ErrorNotice> :
      next !== null ? <Button variant="outline" onClick={() => setOffset(next)}>Load more</Button> :
      !rows.length && <p className="management-muted">{query ? "No matching artifacts." : "Pages you publish or have access to will appear here."}</p>}
  </section>
}

function artifactUrl(url: string, key: string) {
  if (key === "href" && /^(?:#|https?:\/\/)/i.test(url)) return url
  if (key === "src" && /^data:image\/(png|jpeg|webp|gif);base64,/i.test(url)) return url
  return undefined
}

function followSection(event: React.MouseEvent<HTMLElement>) {
  const href = (event.target as Element).closest("a")?.getAttribute("href")
  if (!href?.startsWith("#")) return
  event.preventDefault()
  const slug = (text: string) => text.trim().toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, "").replace(/ +/g, "-")
  for (const heading of event.currentTarget.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
    if (encodeURI(slug(heading.textContent ?? "")) === href.slice(1)) {
      heading.scrollIntoView({ block: "start" })
      break
    }
  }
}

function Sharing({ page, close, saved }: { page: Page; close: () => void; saved: () => void }) {
  const [visibility, setVisibility] = React.useState(page.visibility)
  const [people, setPeople] = React.useState(page.shared_with.map(person => person.user_id).join(", "))
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const levels = ["none", "users", "team", "org", "everyone", "public"]
  const permits = (level: string) => !page.max_audience || levels.indexOf(page.max_audience) >= levels.indexOf(level)
  async function save() {
    setBusy(true)
    try {
      await api.artifact("/" + page.artifact_id, { method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ visibility, expected_updated_at: page.updated_at,
          share_with: people.split(",").map(value => value.trim()).filter(Boolean) }) })
      saved()
    } catch (e) { setError(errorMessage(e)); setBusy(false) }
  }
  return <ManagementDialog open title="Share artifact" description={page.title} onOpenChange={open => { if (!open && !busy) close() }}
    footer={<><Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
      <Button disabled={busy} onClick={() => void save()}>Save access</Button></>}>
    <div className="gateway-form">
      <Field label="General access">
        <select className="management-input" value={visibility} onChange={event => setVisibility(event.target.value)}>
          <option value="private">Only invited people</option>
          {(page.visibility === "team" || (page.team_id && permits("team"))) && <option value="team">Team</option>}
          {(page.visibility === "org" || (page.organization_id && permits("org"))) && <option value="org">Organization</option>}
          {(page.visibility === "everyone" || (page.allow_sharing_with_everyone && permits("everyone"))) && <option value="everyone">Everyone on this gateway</option>}
          {page.visibility === "public" && <option value="public">Public</option>}
        </select>
      </Field>
      {(permits("users") || people) && <Field label="Invited users" hint="Enter gateway user IDs separated by commas.">
        <input value={people} onChange={event => setPeople(event.target.value)} />
      </Field>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </div>
  </ManagementDialog>
}

// Fragment links in srcdoc otherwise resolve against the embedding app URL.
const sectionLinks = `<script>
document.addEventListener("click", event => {
  const href = event.target.closest?.("a")?.getAttribute("href")
  if (href == null || event.defaultPrevented) return
  event.preventDefault()
  if (!href.startsWith("#")) return
  if (href === "#") return window.scrollTo(0, 0)
  try {
    const target = decodeURIComponent(href.slice(1))
    const section = document.getElementById(target) || document.getElementsByName(target)[0]
    section?.scrollIntoView()
  } catch {}
})
</script>`

export function ArtifactViewer({ id, close, items, select }: {
  id: string; close: () => void; items?: string[]; select?: (id: string) => void
}) {
  const [page, setPage] = React.useState<Page>()
  const [error, setError] = React.useState("")
  const [attempt, reload] = React.useReducer(n => n + 1, 0)
  const [sharing, setSharing] = React.useState(false)
  const [copied, setCopied] = React.useState(false)
  const article = React.useRef<HTMLElement>(null)
  const frame = React.useRef<HTMLIFrameElement>(null)
  // The viewer frame hears print requests only once its document has loaded.
  const [frameReady, setFrameReady] = React.useState(false)
  const printing = React.useRef<() => void>(undefined)
  const path = "/artifacts/" + encodeURIComponent(id)
  const index = items?.indexOf(id) ?? -1
  React.useEffect(() => {
    const ctl = new AbortController()
    setError("")
    setPage(undefined)
    setFrameReady(false)
    void api.artifact<Page>("/" + encodeURIComponent(id), { signal: ctl.signal })
      .then(result => { if (!ctl.signal.aborted) setPage(result) })
      .catch(e => { if (!ctl.signal.aborted) setError(errorMessage(e)) })
    return () => ctl.abort()
  }, [id, attempt])
  React.useEffect(() => () => printing.current?.(), [])
  function downloadPdf() {
    if (page?.source.format === "html" && frame.current) return printViewer(frame.current)
    if (page?.source.format !== "markdown" || !article.current) return
    printing.current?.()
    printing.current = printMarkdown(page.title, printableMarkup(article.current))
  }
  React.useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])
  return <aside className="artifact-viewer" aria-label="Artifact preview">
    <header>
      {!items && <Button size="icon" variant="ghost" aria-label="All artifacts" onClick={close}><ArrowLeft /></Button>}
      <strong title={page?.title}>{page?.title || "Artifact"}</strong>
      {items && items.length > 1 && <>
        <Button size="icon" variant="ghost" aria-label="Previous artifact" disabled={index <= 0} onClick={() => select?.(items[index - 1])}><ChevronLeft /></Button>
        <span>{index + 1}/{items.length}</span>
        <Button size="icon" variant="ghost" aria-label="Next artifact" disabled={index === items.length - 1} onClick={() => select?.(items[index + 1])}><ChevronRight /></Button>
      </>}
      {page && <>
        <Button variant="ghost" size="icon" title={copied ? "Copied" : "Copy link"} aria-label="Copy artifact link"
          onClick={() => void navigator.clipboard.writeText(location.origin + path).then(() => setCopied(true), () => setError("Couldn’t copy link."))}>
          {copied ? <Check /> : <Link />}</Button>
        <Button variant="ghost" size="icon" title="Download PDF" aria-label="Download PDF"
          disabled={page.source.format === "html" && !frameReady} onClick={downloadPdf}><FileDown /></Button>
        {page.can_edit && page.updated_at && <Button variant="outline" size="sm" onClick={() => setSharing(true)}>Share</Button>}
        {items && <Button asChild variant="ghost" size="icon"><a href={path} target="_blank" rel="noreferrer" aria-label="Open artifact in new tab"><ArrowUpRight /></a></Button>}
      </>}
      {items && <Button variant="ghost" size="icon" aria-label="Close artifact" onClick={close}><X /></Button>}
    </header>
    {error && <ErrorNotice>{error} <Button variant="ghost" onClick={reload}><RefreshCw />Retry</Button></ErrorNotice>}
    {!page && !error && <p role="status">Loading artifact…</p>}
    {page && (page.source.format === "html"
      ? <iframe ref={frame} onLoad={() => setFrameReady(true)} title={page.title} sandbox={frameSandbox} referrerPolicy="no-referrer" srcDoc={viewerHead(page.title) + sectionLinks + page.source.content} />
      : <article ref={article} onClick={followSection}><Markdown text={page.source.content} urlTransform={artifactUrl} /></article>)}
    {page && sharing && <Sharing page={page} close={() => setSharing(false)} saved={() => { setSharing(false); reload() }} />}
  </aside>
}
