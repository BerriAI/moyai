import React from "react"
import { ChevronDown, ChevronRight, File, Folder, Link2, LoaderCircle, PanelRight, RefreshCw, X } from "lucide-react"
import { canUseSessionGit, workspaceMediaType, type Session, type SessionGitChange, type SessionGitRepository, type SessionWorkspaceEntry, type SessionWorkspaceFile } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { errorMessage } from "./ManagementUI"
import { SearchSelect } from "./SearchSelect"
import { EditPreview } from "./SessionActivity"
import type { SessionTimeline } from "./sessionTimeline"
import { decodeBase64Text, formatByteSize, parseUnifiedDiff, type FileDiff } from "./diff"
import "./workspace.css"

const STATUS_LABELS: Record<SessionGitChange["status"], { letter: string; label: string }> = {
  added: { letter: "A", label: "Added" },
  modified: { letter: "M", label: "Modified" },
  deleted: { letter: "D", label: "Deleted" },
  renamed: { letter: "R", label: "Renamed" },
  untracked: { letter: "U", label: "Untracked" },
}

export function WorkspacePanel({ session, timeline, expanded, onExpand, onClose }: {
  session: Session
  timeline: SessionTimeline
  expanded: boolean
  onExpand: (expanded: boolean) => void
  onClose: () => void
}) {
  const ready = Boolean(session.sandboxId) && canUseSessionGit(session.status)
  const running = session.status === "running" || session.status === "waiting_approval"
  const [tab, setTab] = React.useState<"changes" | "files">("changes")
  return (
    <aside className="workspace-panel" aria-label="Workspace">
      <div className="workspace-toolbar">
        {ready ? <div className="workspace-tabs" role="tablist" aria-label="Workspace view">
          <button type="button" role="tab" aria-selected={tab === "changes"} onClick={() => setTab("changes")}>Diff</button>
          <button type="button" role="tab" aria-selected={tab === "files"} onClick={() => setTab("files")}>Files</button>
        </div> : <strong className="workspace-repo">Latest edits by file</strong>}
        <Button size="icon" variant="ghost" title={expanded ? "Show chat" : "Expand workspace"} className="workspace-expand"
          aria-label={expanded ? "Show chat" : "Expand workspace"} onClick={() => onExpand(!expanded)}><PanelRight /></Button>
        <Button size="icon" variant="ghost" aria-label="Close workspace" title="Close workspace" onClick={onClose}><X /></Button>
      </div>
      {!ready ? <RecordedChanges timeline={timeline} /> : tab === "changes"
        ? <WorkspaceChanges session={session} running={running} completedTurn={timeline.completedTurn} />
        : <WorkspaceFiles session={session} completedTurn={timeline.completedTurn} />}
    </aside>
  )
}

function RecordedChanges({ timeline }: { timeline: SessionTimeline }) {
  // A paused sandbox has no live Git diff. Older tool cards can be evicted before their paths.
  const edits = new Map<string, React.ComponentProps<typeof EditPreview>>()
  for (const item of timeline.items) {
    if (item.kind !== "activity") continue
    for (const tool of item.tools) {
      if (tool.state !== "done") continue
      for (const edit of tool.details?.edits ?? []) edits.set(edit.path, edit)
    }
  }
  return <div className="workspace-body">
    <ul className="workspace-changes" aria-label="Changed files">
      {timeline.files.map(path => {
        const edit = edits.get(path)
        return <li key={path} className="min-w-0 wrap-anywhere">
          {edit ? <EditPreview {...edit} /> : <code className="workspace-change-file">{path}</code>}
        </li>
      })}
    </ul>
    {timeline.filesTruncated && <p className="workspace-note">Additional changed files were omitted.</p>}
  </div>
}

function WorkspaceChanges({ session, running, completedTurn }: {
  session: Session; running: boolean; completedTurn?: string
}) {
  const { id } = session
  const [repositories, setRepositories] = React.useState<SessionGitRepository[] | "failed">()
  const [path, setPath] = React.useState("")
  // Results carry the checkout they were read from, so a stale response never renders under another repository.
  const [loaded, setLoaded] = React.useState<{ path: string; files: SessionGitChange[]; truncated: boolean }>()
  const [error, setError] = React.useState("")
  const [loading, setLoading] = React.useState(false)
  const [refreshedAt, setRefreshedAt] = React.useState(0)
  const repos = repositories === "failed" ? undefined : repositories
  const repo = repos?.find(item => item.path === path) ?? repos?.[0]
  const changes = loaded && loaded.path === repo?.path ? loaded : undefined

  React.useEffect(() => {
    const controller = new AbortController()
    void api.sessionGit(id, controller.signal)
      .then(result => { if (!controller.signal.aborted) setRepositories(result.repositories) })
      // A failed refresh keeps the last known checkouts; only the first load reports the failure.
      .catch(() => { if (!controller.signal.aborted) setRepositories(current => Array.isArray(current) ? current : "failed") })
    return () => controller.abort()
    // The checkout list also resolves pull-request state on GitHub, so the 15s poll leaves it alone.
  }, [id, completedTurn, repositories === "failed" ? refreshedAt : 0])

  React.useEffect(() => {
    if (!repo) return
    const controller = new AbortController()
    setLoading(true)
    const target = repo.path
    void api.sessionGitChanges(id, target, controller.signal)
      .then(result => {
        if (controller.signal.aborted) return
        setLoaded({ path: target, files: result.files, truncated: result.truncated })
        setError("")
      })
      .catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [id, repo?.path, completedTurn, refreshedAt])

  // A running agent keeps editing; refresh the list at a gentle cadence while watching it.
  React.useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => setRefreshedAt(Date.now()), 15000)
    return () => window.clearInterval(timer)
  }, [running])

  if (repositories === "failed") return (
    <div className="workspace-body">
      <p className="workspace-error" role="alert">The workspace checkouts could not be loaded.</p>
      <Button variant="outline" size="sm" onClick={() => setRefreshedAt(Date.now())}><RefreshCw /> Retry</Button>
    </div>
  )
  if (repositories === undefined || (repo && !changes && !error)) return <WorkspaceLoading />
  if (!repo) return <p className="workspace-note">No Git checkout was found in this workspace yet.</p>
  return (
    <div className="workspace-body">
      <div className="workspace-context">
        {repositories.length > 1 && <SearchSelect compact label="Repository" value={repo.path}
          options={repositories.map(item => ({ value: item.path, label: `${item.repository} (${item.path})` }))}
          onChange={setPath} />}
        <span className="workspace-repo" title={`${repo.repository} · ${repo.branch ?? "Detached HEAD"}`}>
          {repo.repository} · {repo.branch ?? "Detached HEAD"}
        </span>
        <Button size="icon" variant="ghost" aria-label="Refresh changes" title="Refresh changes"
          disabled={loading} onClick={() => setRefreshedAt(Date.now())}>
          {loading ? <LoaderCircle className="spinning" /> : <RefreshCw />}
        </Button>
      </div>
      {error && <p className="workspace-error" role="alert">{error}</p>}
      {changes && changes.files.length === 0 && !error && <p className="workspace-note">No uncommitted changes in this checkout.</p>}
      {!error && changes && changes.files.length > 0 && (
        <ul className="workspace-changes" aria-label="Changed files">
          {changes.files.map(change => <ChangedFile key={`${repo.path}:${change.status}:${change.file}`} sessionId={id}
            path={repo.path} change={change} completedTurn={completedTurn} refreshedAt={refreshedAt} />)}
        </ul>
      )}
      {!error && changes?.truncated && <p className="workspace-note">Additional changed files were omitted.</p>}
    </div>
  )
}

function ChangedFile({ sessionId, path, change, completedTurn, refreshedAt }: {
  sessionId: string; path: string; change: SessionGitChange; completedTurn?: string; refreshedAt: number
}) {
  const [open, setOpen] = React.useState(false)
  const [diff, setDiff] = React.useState<FileDiff>()
  const [error, setError] = React.useState("")
  const status = STATUS_LABELS[change.status]

  React.useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setError("")
    void api.sessionGitPatch(sessionId, path, change.file, change.from, controller.signal)
      .then(patch => { if (!controller.signal.aborted) setDiff(parseUnifiedDiff(patch)) })
      .catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)) })
    return () => controller.abort()
  }, [open, sessionId, path, change.file, change.from, completedTurn, refreshedAt])

  return (
    <li className="workspace-change">
      <button type="button" className="workspace-change-row" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
        <span className={`workspace-status status-${change.status}`} title={status.label} aria-label={status.label}>{status.letter}</span>
        <code className="workspace-change-file">{change.from ? `${change.from} → ${change.file}` : change.file}</code>
        {open && diff && !diff.binary && (
          <span className="workspace-change-counts">
            <span className="diff-added">+{diff.additions}</span> <span className="diff-removed">−{diff.deletions}</span>
          </span>
        )}
      </button>
      {open && (
        error ? <p className="workspace-error" role="alert">{error}</p>
          : !diff ? <WorkspaceLoading />
            : <DiffView diff={diff} />
      )}
    </li>
  )
}

function DiffView({ diff }: { diff: FileDiff }) {
  if (diff.binary) return <p className="workspace-note">This is a binary file.</p>
  if (!diff.hunks.length) return <p className="workspace-note">No line changes to show. The file may only be renamed or change mode.</p>
  return (
    <div className="workspace-diff">
      {diff.hunks.map((hunk, index) => (
        <React.Fragment key={index}>
          <div className="diff-hunk">{hunk.header}</div>
          {hunk.lines.map((line, lineIndex) => (
            <div key={lineIndex} className={`diff-line diff-${line.kind}`}>
              <span className="diff-gutter" aria-hidden>{line.oldLine ?? ""}</span>
              <span className="diff-gutter" aria-hidden>{line.newLine ?? ""}</span>
              <span className="diff-sign" aria-hidden>{line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}</span>
              <span className="diff-text">{line.text}</span>
            </div>
          ))}
        </React.Fragment>
      ))}
    </div>
  )
}

function WorkspaceFiles({ session, completedTurn }: { session: Session; completedTurn?: string }) {
  const { id } = session
  const [dir, setDir] = React.useState(".")
  // Results carry the path they were read for, so a stale response never renders under another location.
  const [listing, setListing] = React.useState<{ dir: string; entries: SessionWorkspaceEntry[]; truncated: boolean }>()
  const [file, setFile] = React.useState<string>()
  const [loaded, setLoaded] = React.useState<{ file: string; content: SessionWorkspaceFile }>()
  const [error, setError] = React.useState("")
  // Navigating after a failure must re-read even when the location is unchanged.
  const [reload, setReload] = React.useState(0)
  const entries = listing && listing.dir === dir ? listing : undefined
  const content = loaded && loaded.file === file ? loaded.content : undefined

  React.useEffect(() => {
    if (file) return
    const controller = new AbortController()
    const target = dir
    void api.workspaceFiles(id, target, controller.signal)
      .then(result => {
        if (controller.signal.aborted) return
        setListing({ dir: target, entries: result.entries, truncated: result.truncated })
        setError("")
      })
      .catch(err => {
        if (controller.signal.aborted) return
        // The failed location's previous result must not resurface as if the read had succeeded.
        setListing(current => current?.dir === target ? undefined : current)
        setError(errorMessage(err))
      })
    return () => controller.abort()
  }, [id, dir, file, completedTurn, reload])

  const mediaType = file ? workspaceMediaType(file) : undefined

  React.useEffect(() => {
    if (!file || mediaType) return
    const controller = new AbortController()
    const target = file
    void api.workspaceFile(id, target, controller.signal)
      .then(result => {
        if (controller.signal.aborted) return
        setLoaded({ file: target, content: result })
        setError("")
      })
      .catch(err => {
        if (controller.signal.aborted) return
        setLoaded(current => current?.file === target ? undefined : current)
        setError(errorMessage(err))
      })
    return () => controller.abort()
  }, [id, file, mediaType, completedTurn, reload])

  const segments = dir === "." ? [] : dir.split("/")
  const navigate = (nextDir: string) => {
    setFile(undefined)
    setError("")
    setDir(nextDir)
    setReload(value => value + 1)
  }
  const crumbs = [
    <button type="button" key="." onClick={() => navigate(".")}>workspace</button>,
    ...segments.map((part, index) => (
      <button type="button" key={index} onClick={() => navigate(segments.slice(0, index + 1).join("/"))}>{part}</button>
    )),
    ...(file ? [<span key="file">{file.split("/").at(-1)}</span>] : []),
  ]
  return (
    <div className="workspace-body">
      <nav className="workspace-crumbs" aria-label="Workspace path">
        {crumbs.flatMap((crumb, index) => index ? [<ChevronRight key={`sep-${index}`} size={12} aria-hidden />, crumb] : [crumb])}
      </nav>
      {error && <p className="workspace-error" role="alert">{error}</p>}
      {/* A failed read hides the previous result: a deleted file must not keep its old preview. */}
      {error ? null : file ? (
        mediaType ? <MediaView key={`${file}:${reload}`} sessionId={id} file={file} type={mediaType} />
          : !content ? <WorkspaceLoading /> : <FileView file={file} content={content} />
      ) : !entries ? <WorkspaceLoading /> : (
        <>
          <ul className="workspace-entries" aria-label="Folder contents">
            {entries?.entries.map(entry => (
              <li key={entry.name}>
                <button type="button" className="workspace-entry" disabled={entry.kind === "symlink" || entry.kind === "other"}
                  onClick={() => {
                    const target = dir === "." ? entry.name : `${dir}/${entry.name}`
                    if (entry.kind === "dir") navigate(target)
                    else {
                      setError("")
                      setFile(target)
                      setReload(value => value + 1)
                    }
                  }}>
                  {entry.kind === "dir" ? <Folder size={14} aria-label="Folder" />
                    : entry.kind === "symlink" ? <Link2 size={14} aria-label="Symbolic link" />
                      : <File size={14} aria-hidden />}
                  <code>{entry.name}</code>
                  {entry.size !== undefined && <span className="workspace-entry-size">{formatByteSize(entry.size)}</span>}
                </button>
              </li>
            ))}
          </ul>
          {entries?.entries.length === 0 && <p className="workspace-note">This folder is empty.</p>}
          {entries?.truncated && <p className="workspace-note">Additional entries were omitted.</p>}
        </>
      )}
    </div>
  )
}

function FileView({ file, content }: { file: string; content: SessionWorkspaceFile }) {
  const lines = React.useMemo(() => {
    if (content.binary) return []
    // The trailing newline ends the last line; it is not an extra blank line.
    const split = decodeBase64Text(content.content).split("\n")
    if (split.at(-1) === "") split.pop()
    return split
  }, [content])
  return (
    <div className="workspace-file" aria-label={file}>
      <p className="workspace-file-meta">{formatByteSize(content.size)}{content.truncated && " · showing the first part"}{content.binary && " · binary file"}</p>
      {content.binary
        ? <p className="workspace-note">This file is not a text file, so there is no preview.</p>
        : (
          <div className="workspace-code">
            {lines.map((line, index) => (
              <div key={index} className="code-line">
                <span className="diff-gutter" aria-hidden>{index + 1}</span>
                <span className="diff-text">{line}</span>
              </div>
            ))}
          </div>
        )}
    </div>
  )
}

// Unlike text previews, media is not re-read when a turn completes: that would cut off playback. Reopening the file re-reads it.
function MediaView({ sessionId, file, type }: { sessionId: string; file: string; type: string }) {
  const [media, setMedia] = React.useState<{ url: string; size: number }>()
  const [error, setError] = React.useState("")

  React.useEffect(() => {
    const controller = new AbortController()
    let url: string | undefined
    void api.workspaceMedia(sessionId, file, controller.signal)
      .then(blob => {
        if (controller.signal.aborted) return
        // The server already restricts the type; re-tag the blob so the element never sniffs it.
        url = URL.createObjectURL(new Blob([blob], { type }))
        setMedia({ url, size: blob.size })
        setError("")
      })
      .catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)) })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [sessionId, file, type])

  const name = file.split("/").at(-1)
  return (
    <div className="workspace-file" aria-label={file}>
      {error ? <p className="workspace-error" role="alert">{error}</p> : !media ? <WorkspaceLoading /> : <>
        <p className="workspace-file-meta">
          {formatByteSize(media.size)} · <a href={media.url} download={name}>Download</a>
        </p>
        <div className="workspace-media">
          {type.startsWith("image/") ? <img src={media.url} alt={name} />
            : type.startsWith("video/") ? <video src={media.url} controls playsInline />
              : <audio src={media.url} controls />}
        </div>
      </>}
    </div>
  )
}

function WorkspaceLoading() {
  return <p className="workspace-note" role="status"><LoaderCircle size={14} className="spinning" aria-hidden /> Loading…</p>
}
