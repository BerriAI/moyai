import React from "react"
import { Check, ChevronDown, ChevronRight, ChevronUp, Circle, Clock, ExternalLink, GitMerge, GitPullRequest, GitPullRequestClosed, LoaderCircle, PanelRight, RefreshCw, X } from "lucide-react"
import type { PullRequestDetails, PullRequestFile, PullRequestRef } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { errorMessage } from "./ManagementUI"
import { GitHubHtml } from "./Markdown"
import { PullRequestActions } from "./PullRequestActions"
import { SearchSelect } from "./SearchSelect"
import { DiffView, STATUS_LABELS } from "./WorkspacePanel"
import { parseUnifiedDiff } from "./diff"
import { botsFact, botStates, changeNumber, checksFact, descriptionImages, filesByFolder, hostName, isViewed, pullRequestKey, pullRequestUrl, reviewFact, viewMark, type Fact, type ViewedFiles } from "./pullRequestState"
import "./workspace.css"
import "./pull-request.css"

const CHECK_POLL_MS = 30_000
// GitHub usually settles a merge verdict within seconds of a push.
const VERDICT_POLL_MS = 5_000
// Long enough for a bot to pick up a push. One that never returns must not keep the panel loading forever.
const BOT_WAIT_MS = 15 * 60_000
const CHECK_WAIT_MS = 2 * 60_000
const states = {
  open: { label: "Open", Icon: GitPullRequest },
  merged: { label: "Merged", Icon: GitMerge },
  closed: { label: "Closed", Icon: GitPullRequestClosed },
}
const shortName = (pr: PullRequestRef, all: PullRequestRef[] = []) => {
  const name = pr.repository.split("/").at(-1)!
  // Two repositories can share a name, so the picker spells out the full path when they do.
  const shared = all.some(other => other.repository !== pr.repository && other.repository.split("/").at(-1) === name)
  return `${shared ? pr.repository : name}${changeNumber(pr.repository, pr.number)}`
}
/** Name first, so a narrow picker cuts off the folder instead. */
const fileLabel = (path: string) => path.replace(/^(.*)\/([^/]+)$/, "$2 · $1")

export function PullRequestPanel({ sessionId, pullRequests, selected, onSelect, completedTurn, expanded, onExpand, onClose }: {
  sessionId: string
  pullRequests: PullRequestRef[]
  selected?: PullRequestRef
  onSelect: (pr: PullRequestRef) => void
  completedTurn?: string
  expanded: boolean
  onExpand: (expanded: boolean) => void
  onClose: () => void
}) {
  // Pin what opened first, so a background reorder of the list never swaps the pull request under review.
  const [opened] = React.useState(() => pullRequestKey(selected ?? pullRequests[0]!))
  const wanted = selected ? pullRequestKey(selected) : opened
  const current = pullRequests.find(pr => pullRequestKey(pr) === wanted) ?? pullRequests[0]!
  const key = pullRequestKey(current)
  const [tab, setTab] = React.useState<"overview" | "files">("overview")
  // The chosen file belongs to one pull request and is dropped when another opens.
  const [chosen, setChosen] = React.useState<{ key: string; path: string }>()
  const path = chosen?.key === key ? chosen.path : undefined
  const setPath = (value: string | undefined) => setChosen(value === undefined ? undefined : { key, path: value })
  // Results carry the pull request they belong to, so a slow response never shows under another one.
  const [loaded, setLoaded] = React.useState<{ key: string; details: PullRequestDetails }>()
  const [failure, setFailure] = React.useState<{ key: string; message: string }>()
  const [loading, setLoading] = React.useState(false)
  const [refresh, setRefresh] = React.useState(0)
  const details = loaded?.key === key ? loaded.details : undefined
  const error = failure?.key === key ? failure.message : undefined

  React.useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    void api.pullRequest(sessionId, current, controller.signal)
      .then(result => {
        if (controller.signal.aborted) return
        setLoaded({ key, details: result })
        setFailure(undefined)
      })
      .catch(err => { if (!controller.signal.aborted) setFailure({ key, message: errorMessage(err) }) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [sessionId, key, completedTurn, refresh])

  const botsUntil = React.useMemo(() => Date.now() + BOT_WAIT_MS, [details?.headSha])
  const checksUntil = React.useMemo(() => Date.now() + CHECK_WAIT_MS, [details?.headSha])
  // CI and bots can take a moment to start on a new commit, so keep looking briefly even before any run shows up.
  const waiting = details?.checks?.some(check => check.state === "pending") || details?.bots?.some(bot =>
    bot.state === "running" || (bot.state === "outdated" && Date.now() < botsUntil))
    || (!details?.checks?.length && Date.now() < checksUntil)
  const pollMs = details?.state !== "open" ? 0 : details.mergeState === "checking" ? VERDICT_POLL_MS : waiting ? CHECK_POLL_MS : 0
  React.useEffect(() => {
    // A poll would cancel a load still in flight, so a slow one could never finish.
    if (!pollMs || loading) return
    const timer = window.setInterval(() => { if (!document.hidden) setRefresh(value => value + 1) }, pollMs)
    return () => window.clearInterval(timer)
  }, [pollMs, loading])

  // The whole panel takes the shortcuts, since expanding it or switching tabs leaves focus in the toolbar.
  const shortcuts = React.useRef<(key: string) => boolean>(null)
  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement
    // Menus and dialogs render elsewhere in the page but still bubble through React.
    if (event.metaKey || event.ctrlKey || event.altKey || !event.currentTarget.contains(target)
      || target.closest("input:not([type=checkbox]), dialog, .pull-request-confirm")) return
    if (shortcuts.current?.(event.key.toLowerCase())) event.preventDefault()
  }
  return <aside className="workspace-panel pull-request-panel" aria-label="Pull request" onKeyDown={onKeyDown}>
    <div className="workspace-toolbar">
      {pullRequests.length > 1
        ? <SearchSelect compact label="Pull request" value={key}
            options={pullRequests.map(pr => ({ value: pullRequestKey(pr), label: shortName(pr, pullRequests) }))}
            onChange={value => {
              setPath(undefined)
              onSelect(pullRequests.find(pr => pullRequestKey(pr) === value)!)
            }} />
        : <strong className="pull-request-name">{shortName(current, pullRequests)}</strong>}
      <div className="workspace-tabs" role="tablist" aria-label="Pull request view">
        <button type="button" role="tab" aria-selected={tab === "overview"} onClick={() => setTab("overview")}>Overview</button>
        <button type="button" role="tab" aria-selected={tab === "files"} onClick={() => setTab("files")}>
          Files{details && ` ${details.changedFiles}`}
        </button>
      </div>
      <Button size="icon" variant="ghost" aria-label="Refresh pull request" title="Refresh" disabled={loading}
        onClick={() => setRefresh(value => value + 1)}>{loading ? <LoaderCircle className="spinning" /> : <RefreshCw />}</Button>
      <Button size="icon" variant="ghost" asChild><a href={details?.url ?? pullRequestUrl(current)} target="_blank" rel="noreferrer"
        aria-label={`Open on ${hostName(current.repository)}`} title={`Open on ${hostName(current.repository)}`}><ExternalLink /></a></Button>
      <Button size="icon" variant="ghost" className="workspace-expand" title={expanded ? "Show chat" : "Expand pull request"}
        aria-label={expanded ? "Show chat" : "Expand pull request"} onClick={() => onExpand(!expanded)}><PanelRight /></Button>
      <Button size="icon" variant="ghost" aria-label="Close pull request panel" title="Close" onClick={onClose}><X /></Button>
    </div>
    {error && <p className="workspace-error" role="alert">
      {details ? `Showing the last loaded version. ${error}` : error}
    </p>}
    {!details ? !error && <p className="workspace-note" role="status"><LoaderCircle size={14} className="spinning" aria-hidden /> Loading pull request…</p>
      : tab === "overview" ? <Overview details={details} />
        : <Files key={key} details={details} path={path} onSelect={setPath} shortcuts={shortcuts} />}
    {details && <PullRequestActions key={`actions-${key}`} sessionId={sessionId} pullRequest={current} details={details}
      onChanged={() => setRefresh(value => value + 1)} />}
  </aside>
}

/** One line per question: did checks pass, did the bots pass, has anyone approved. */
function StatusRow({ label, fact }: { label: string; fact: Fact }) {
  const Icon = fact.tone === "success" ? Check : fact.tone === "danger" ? X : fact.tone === "warning" ? Clock : Circle
  return <li data-tone={fact.tone}>
    <Icon size={14} aria-hidden /><span>{label}</span>
    <strong>{fact.value}</strong>{fact.detail && <small title={fact.detail}>{fact.detail}</small>}
  </li>
}

const Counts = ({ additions, deletions }: Pick<PullRequestFile, "additions" | "deletions">) => additions === null || deletions === null ? null
  : <span className="pull-request-counts"><span className="diff-added">+{additions}</span> <span className="diff-removed">−{deletions}</span></span>

function FileStatus({ status }: Pick<PullRequestFile, "status">) {
  const { letter, label } = STATUS_LABELS[status]
  return <span className={`workspace-status status-${status}`} title={label} aria-label={label}>{letter}</span>
}

export function Overview({ details }: { details: PullRequestDetails }) {
  const images = React.useMemo(() => descriptionImages(details.bodyHtml), [details.bodyHtml])
  const dialog = React.useRef<HTMLDialogElement>(null)
  const [preview, setPreview] = React.useState<{ src: string; alt: string }>()
  // A long description is thousands of elements and stays collapsed, so the overview does not wait for it.
  // It is drawn in the first quiet moment after, or at once when it is opened before that.
  const [described, setDescribed] = React.useState(false)
  React.useEffect(() => {
    if (described) return
    const draw = () => setDescribed(true)
    if (!window.requestIdleCallback) {
      const timer = window.setTimeout(draw, 200)
      return () => window.clearTimeout(timer)
    }
    const idle = window.requestIdleCallback(draw, { timeout: 2000 })
    return () => window.cancelIdleCallback(idle)
  }, [described])
  const { label, Icon } = states[details.state]
  const failed = details.checks?.filter(check => check.state === "failed") ?? []
  return <div className="workspace-body pull-request-overview">
    <h2>{details.title} <span>{changeNumber(details.repository, details.number)}</span></h2>
    <p className="pull-request-byline">
      <span className="pull-request-state" data-state={details.state}><Icon size={13} aria-hidden /> {details.draft && details.state === "open" ? "Draft" : label}</span>
      {" "}<code>{details.branch}</code> into <code>{details.baseBranch}</code> · {details.changedFiles} {details.changedFiles === 1 ? "file" : "files"} <Counts {...details} />
    </p>
    <ul className="pull-request-status" aria-label="Status">
      <StatusRow label="Checks" fact={checksFact(details.checks, details.provider)} />
      <StatusRow label="Review bots" fact={botsFact(details.bots, details.provider)} />
      <StatusRow label="Approval" fact={reviewFact(details.reviews, details.provider)} />
    </ul>
    {failed.length > 0 && <section aria-label="Failed checks">
      <h3>Failed checks</h3>
      <ul className="pull-request-files">{failed.map((check, index) => <li key={`${index}:${check.name}`}>
        {check.url ? <a href={check.url} target="_blank" rel="noreferrer"><X size={14} className="diff-removed" aria-hidden /><span>{check.name}</span><ExternalLink size={14} aria-hidden /></a>
          : <span className="pull-request-check"><X size={14} className="diff-removed" aria-hidden />{check.name}</span>}
      </li>)}</ul>
    </section>}
    {details.bots?.some(bot => bot.state !== "passed") && <section aria-label="Review bots">
      <h3>Review bots</h3>
      <ul className="pull-request-files">{details.bots.map(bot => {
        const content = <>
          {bot.state === "passed" ? <Check size={14} className="diff-added" aria-hidden />
            : bot.state === "findings" ? <X size={14} className="diff-removed" aria-hidden /> : <Clock size={14} aria-hidden />}
          <span>{bot.name}</span><small>{botStates[bot.state]}{bot.score && ` · ${bot.score}`}</small>
        </>
        return <li key={bot.name}>{bot.url ? <a href={bot.url} target="_blank" rel="noreferrer">{content}<ExternalLink size={14} aria-hidden /></a>
          : <span className="pull-request-check">{content}</span>}</li>
      })}</ul>
    </section>}
    {images.length > 0 && <section aria-label="Images">
      <h3>Images</h3>
      <div className="pull-request-images">{images.map((image, index) => <button key={image.src} type="button" title="View full size"
        onClick={() => { setPreview(image); dialog.current?.showModal() }}>
        <img src={image.src} alt={image.alt || `Image ${index + 1}`} loading="lazy" />
      </button>)}</div>
    </section>}
    <details className="pull-request-description" onToggle={event => { if (event.currentTarget.open) setDescribed(true) }}>
      <summary><ChevronRight size={14} aria-hidden /> Description</summary>
      {!details.bodyHtml ? <p className="management-muted">No description.</p> : described && <GitHubHtml html={details.bodyHtml} />}
    </details>
    <dialog ref={dialog} aria-label="Image preview" onClose={() => setPreview(undefined)}
      onClick={event => { if (event.target === event.currentTarget) dialog.current?.close() }}>
      {preview && <>
        <Button variant="ghost" size="icon" aria-label="Close preview" onClick={() => dialog.current?.close()}><X /></Button>
        <img src={preview.src} alt={preview.alt} />
      </>}
    </dialog>
  </div>
}

function Omitted({ details }: { details: PullRequestDetails }) {
  const omitted = details.changedFiles - details.files.length
  return omitted > 0 ? <p className="workspace-note">{omitted} more {omitted === 1 ? "file is" : "files are"} only on {details.provider}.</p> : null
}

function useViewedFiles(details: PullRequestDetails) {
  const storageKey = `moyai:viewed:${pullRequestKey(details)}`
  const [viewed, setViewed] = React.useState<ViewedFiles>(() => {
    try { return JSON.parse(localStorage.getItem(storageKey) ?? "{}") as ViewedFiles } catch { return {} }
  })
  const toggle = (file: PullRequestFile) => {
    const { [file.path]: _, ...rest } = viewed
    const next = isViewed(viewed, file) ? rest : { ...rest, [file.path]: viewMark(file) }
    setViewed(next)
    try { localStorage.setItem(storageKey, JSON.stringify(next)) } catch { /* Storage is full or blocked; keep it for this visit. */ }
  }
  return { viewed, toggle }
}

function Files({ details, path, onSelect, shortcuts }: {
  details: PullRequestDetails; path?: string; onSelect: (path: string) => void; shortcuts: React.RefObject<((key: string) => boolean) | null>
}) {
  const { viewed, toggle } = useViewedFiles(details)
  const [filter, setFilter] = React.useState("")
  const review = React.useRef<HTMLDivElement>(null)
  const body = React.useRef<HTMLDivElement>(null)
  const { files } = details
  const index = Math.max(0, files.findIndex(file => file.path === path))
  const file = files[index]
  const diff = React.useMemo(() => file?.patch === undefined ? undefined : parseUnifiedDiff(file.patch), [file?.patch])
  // Opening a file from Overview removes the focused row, which would leave the panel without focus.
  React.useEffect(() => { review.current?.focus({ preventScroll: true }) }, [])
  React.useEffect(() => { body.current?.scrollTo({ top: 0 }) }, [file?.path])
  const step = (delta: number) => {
    const next = files[index + delta]
    if (next) onSelect(next.path)
  }
  React.useEffect(() => {
    shortcuts.current = key => {
      if (!file || !["j", "k", "v"].includes(key)) return false
      if (key === "v") toggle(file)
      else step(key === "j" ? 1 : -1)
      return true
    }
    return () => { shortcuts.current = null }
  })
  if (!file) return <p className="workspace-note">{details.changedFiles ? `No files returned` : `No files changed`}</p>
  const query = filter.trim().toLowerCase()
  const shown = filesByFolder(query ? files.filter(item => item.path.toLowerCase().includes(query)) : files)
  return <div ref={review} className="pull-request-review" tabIndex={-1}>
    <nav className="pull-request-tree" aria-label="Changed files">
      <input type="search" value={filter} onChange={event => setFilter(event.target.value)} placeholder="Filter files" aria-label="Filter files" />
      <p>{files.filter(item => isViewed(viewed, item)).length} of {files.length} viewed</p>
      {shown.map(group => <React.Fragment key={group.folder}>
        {group.folder && <div className="pull-request-folder" title={group.folder}>{group.folder}</div>}
        {group.files.map(item => <button key={item.path} type="button" title={item.path} aria-current={item === file || undefined} onClick={() => onSelect(item.path)}>
          {isViewed(viewed, item) ? <Check size={14} aria-label="Viewed" /> : <FileStatus status={item.status} />}
          <code>{item.path.split("/").at(-1)}</code><Counts {...item} />
        </button>)}
      </React.Fragment>)}
      {!shown.length && <p>No files match.</p>}
      <Omitted details={details} />
    </nav>
    <div className="pull-request-file">
      <div className="pull-request-file-bar">
        <div className="pull-request-jump"><SearchSelect compact label="File" value={file.path}
          options={files.map(item => ({ value: item.path, label: fileLabel(item.path) }))} onChange={onSelect} /></div>
        <span className="pull-request-path"><FileStatus status={file.status} /><code title={file.path}>{file.from ? `${file.from} → ${file.path}` : file.path}</code></span>
        <Counts {...file} />
        <label><input type="checkbox" checked={isViewed(viewed, file)} onChange={() => toggle(file)} title="Mark viewed (V)" /> Viewed</label>
        <span className="pull-request-position">{index + 1} of {files.length}</span>
        <Button size="icon" variant="ghost" aria-label="Previous file" title="Previous file (K)" disabled={index === 0} onClick={() => step(-1)}><ChevronUp /></Button>
        <Button size="icon" variant="ghost" aria-label="Next file" title="Next file (J)" disabled={index === files.length - 1} onClick={() => step(1)}><ChevronDown /></Button>
      </div>
      <div className="pull-request-omitted"><Omitted details={details} /></div>
      <div className="workspace-body" ref={body}>
        {diff ? <DiffView diff={diff} />
          : <p className="workspace-note"><span>{file.status === "renamed" ? "Renamed. No diff to show." : "No diff to show."} <a href={`${details.url}/${details.provider === "GitLab" ? "diffs" : "files"}`} target="_blank" rel="noreferrer">Open on {details.provider}</a></span></p>}
      </div>
    </div>
  </div>
}
