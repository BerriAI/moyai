import React from "react"
import { ArrowDown, ArrowUpRight, Check, Copy, Download, FileText, Globe, LoaderCircle } from "lucide-react"
import type { Approval, ComputerMedia, HarnessEntry, Session } from "@moyai/shared"
import { captureLinks } from "./computerMedia"
import { UploadedFiles } from "./Attachment"
import { Markdown } from "./Markdown"
import { MessageText } from "./Mention"
import { ApprovalRequest } from "./ApprovalRequest"
import { SessionActivity } from "./SessionActivity"
import { SlackMessage } from "./SlackThread"
import type { SlackMessageView } from "./slackTimeline"
import { selectLiveActivity, type SessionTimeline } from "./sessionTimeline"
import { ErrorNotice } from "./ManagementUI"
import { Button } from "@/components/ui/button"
import { tabHref, type ArtifactTab } from "./artifactTabs"
import { ImageStrip, ImageViewer, sessionImages } from "./SessionImages"
import { InlineArtifact, type ArtifactCache } from "./Artifacts"

function CopyResponse({ text }: { text: string }) {
  const [result, setResult] = React.useState<"copied" | "error">()
  React.useEffect(() => {
    if (!result) return
    const timer = setTimeout(() => setResult(undefined), 2000)
    return () => clearTimeout(timer)
  }, [result])
  const label = result === "copied" ? "Copied" : result ? "Couldn’t copy" : "Copy response"
  return <button className="copy-response" aria-label={label} title={label} onClick={async () => {
    try { await navigator.clipboard.writeText(text); setResult("copied") }
    catch { setResult("error") }
  }}>{result === "copied" ? <Check size={15} /> : <Copy size={15} />}
    <span role="status" className={result === "error" ? "" : "sr-only"}>{result && label}</span>
  </button>
}

// Avoid parsing the entire Markdown history on every streaming update.
const ResponseText = React.memo(function ResponseText({ text, sessionId, media }: {
  text: string; sessionId: string; media?: ComputerMedia[]
}) {
  return <Markdown text={text} urlTransform={captureLinks(sessionId, media)} />
})

function CompactionBanner({ startedAt }: { startedAt: string }) {
  const elapsedSinceStart = () => Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1000))
  const [elapsed, setElapsed] = React.useState(elapsedSinceStart)
  React.useEffect(() => {
    const timer = setInterval(() =>
      setElapsed(Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1000))), 1000)
    return () => clearInterval(timer)
  }, [startedAt])
  return (
    <div className="working">
      <LoaderCircle size={15} className="spinning" aria-hidden />
      <span><span role="status">Compacting conversation</span>
        <span className="compaction-elapsed" aria-hidden> · {elapsed}s</span>
      </span>
    </div>
  )
}

// An image or video the agent showed in chat: a relay-generated image, or a file shared with send_file.
function SharedMedia({ url, kind, filename, text, label = filename, onView }: {
  url: string; kind: "image" | "video"; filename: string; text?: string; label?: string; onView?: () => void
}) {
  const [failed, setFailed] = React.useState(false)
  if (failed) return <span className="management-muted">{kind === "video" ? "Video" : "Image"} unavailable</span>
  return <figure className="generated-image">
    {kind === "video"
      ? <video src={url} controls preload="metadata" playsInline aria-label={label} onError={() => setFailed(true)} />
      : <a href={url} target="_blank" rel="noreferrer" aria-label="Open full-size image" onClick={event => {
        if (!onView || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
        event.preventDefault()
        onView()
      }}>
        <img src={url} alt={label} loading="lazy" onError={() => setFailed(true)} />
      </a>}
    {text && <figcaption>{text}</figcaption>}
    <a href={url} download={filename} className="copy-response"><Download size={15} />Download</a>
  </figure>
}

interface TranscriptProps {
  session: Session
  sessions: Session[]
  timeline: SessionTimeline
  approvals: Approval[]
  harnesses: HarnessEntry[]
  media?: ComputerMedia[]
  running: boolean
  queued?: boolean
  followUpRuns?: Array<{ id: string }>
  activeRunId?: string
  compactionStartedAt?: string
  onSelectSession: (id: string) => void
  onDecideApproval: (approvalId: string, approved: boolean, always?: boolean) => Promise<void>
  yoloAllowed?: boolean
  onSendNow?: (activeRunId: string, queuedRunId: string) => void
  onOpenTab: (tab: ArtifactTab, opener: HTMLElement) => void
  openArtifact?: string
  onOpenArtifact: (id: string) => void
}

export function Transcript({ session, sessions, timeline, approvals, harnesses, media, running, queued = false, followUpRuns, activeRunId, compactionStartedAt, onSelectSession, onDecideApproval, onSendNow, onOpenTab, openArtifact, onOpenArtifact, yoloAllowed = true }: TranscriptProps) {
  const { items, lastUserMessageId } = timeline
  const harnessNames = React.useMemo(() => new Map(harnesses.map(h => [h.id, h.name])), [harnesses])
  const viewport = React.useRef<HTMLDivElement>(null)
  const follow = React.useRef(true)
  const previousUserMessageId = React.useRef<string | undefined>(undefined)
  const [showJump, setShowJump] = React.useState(false)
  const pending = approvals.filter(a => a.status === "pending")
  const [artifactCache] = React.useState<ArtifactCache>(() => new Map())
  const images = React.useMemo(() => sessionImages(session.id, items, Boolean(session.sandboxId)), [session.id, items, session.sandboxId])
  const [viewing, setViewing] = React.useState<string>()
  // A published page can land while its tool is still running. Keep that activity live.
  const last = items.filter(item => item.kind !== "page").at(-1)
  const live = running && !pending.length
  const active = selectLiveActivity(last, live, queued, compactionStartedAt)
  const streaming = last?.kind === "message" && last.event.kind === "assistant_delta"

  function jump() {
    const node = viewport.current
    if (node) node.scrollTop = node.scrollHeight
    follow.current = true
    setShowJump(false)
  }

  React.useLayoutEffect(() => {
    const sent = lastUserMessageId && lastUserMessageId !== previousUserMessageId.current
    previousUserMessageId.current = lastUserMessageId
    if (follow.current || sent) jump()
  }, [items, lastUserMessageId, approvals, running])

  return <div className="transcript-wrap">
    <div className="transcript" role="region" aria-label="Conversation" tabIndex={0} ref={viewport}
      onScroll={event => {
        const node = event.currentTarget
        follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48
        setShowJump(!follow.current)
      }}>
      <div className="transcript-body" onLoadCapture={event => {
        if (follow.current && event.target instanceof HTMLImageElement) jump()
      }}>
        {items.map((item, index) => {
          if (item.kind === "activity") return <React.Fragment key={`activity-${item.id}`}><SessionActivity
            active={item === active} thinking={item.thinking} tools={item.tools} omitted={item.omitted} thought={item.thought} plan={item.plan}
            reasoningTokens={item.reasoningTokens} running={running && !item.finished} />
            <ImageStrip images={images.filter(image => image.itemId === item.id)} onView={setViewing} />
          </React.Fragment>
          if (item.kind === "image") return <SharedMedia key={item.id} kind="image" filename={item.name} label="Generated image" onView={() => setViewing(item.id)}
            url={`/api/sessions/${encodeURIComponent(item.sessionId)}/images/${item.name}`} />
          if (item.kind === "media") return <SharedMedia key={item.id} kind={item.file.kind} filename={item.file.filename} onView={() => setViewing(item.id)}
            text={item.file.text} url={`/api/sessions/${encodeURIComponent(item.sessionId)}/media/${item.file.name}`} />
          if (item.kind === "artifact") return <Button key={item.id} type="button" size="sm" variant="outline"
            className="publication-chip" title={item.artifact.name} onClick={event => onOpenTab({ kind: "artifact", ...item.artifact }, event.currentTarget)}>
            <FileText size={15} /><span>{item.artifact.name}</span>
          </Button>
          if (item.kind === "page") {
            // Pages next to each other share one grid, drawn by the first.
            if (items[index - 1]?.kind === "page") return null
            const end = items.findIndex((next, at) => at > index && next.kind !== "page")
            const pages = items.slice(index, end < 0 ? undefined : end).filter(next => next.kind === "page")
            return <div key={`pages-${item.artifactId}`} className="inline-artifacts">
              {pages.map(page => <InlineArtifact key={page.artifactId + page.id} id={page.artifactId} version={page.id} cache={artifactCache}
                selected={page.artifactId === openArtifact} open={() => onOpenArtifact(page.artifactId)} />)}
            </div>
          }
          if (item.kind === "preview") {
            // A preview opens the live sandbox, which stays with the session owner.
            if (session.sharedBy) return <p key={item.id} className="management-muted">Preview · {item.preview.name}</p>
            const tab = { kind: "preview" as const, ...item.preview }
            return <Button key={item.id} asChild size="sm" variant="outline" className="publication-chip">
              <a href={tabHref(session.id, tab)} title={`Open preview · ${item.preview.name}`} onClick={event => {
                if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
                event.preventDefault()
                onOpenTab(tab, event.currentTarget)
              }}><Globe size={15} /><span>Open preview · {item.preview.name}</span></a>
            </Button>
          }
          const { event, event: { id, kind, payload }, text } = item
          if (kind === "task_started" || kind === "task_result") {
            const taskId = String(payload.taskId)
            return <article key={id} className="message task-message">
              <small>{payload.automationId ? "Automation" : "Background task"} · {String(payload.status ?? "Started")}</small>
              {sessions.some(s => s.id === taskId)
                ? <button onClick={() => onSelectSession(taskId)}>{String(payload.title)} <ArrowUpRight size={14} /></button>
                : <strong>{String(payload.title)}</strong>}
              {text && <ResponseText text={text} sessionId={session.id} media={media} />}
            </article>
          }
          if (kind === "user_message" && payload.slack) return <SlackMessage key={id} sessionId={session.id} message={payload.slack as SlackMessageView} />
          if (kind === "user_message") {
            const queuedRunId = event.runId
            const author = session.sharedBy
            const queuePos = followUpRuns && queuedRunId ? followUpRuns.findIndex(r => r.id === queuedRunId) : -1
            return <article key={id} className={author ? "message shared-message" : "message user-message"} aria-label={author ?? "You"}>
              {author && <strong>{author}</strong>}
              <MessageText text={text} mentions={payload.mentions} />
              {Array.isArray(payload.uploads) && <UploadedFiles sessionId={session.id} seq={event.seq} files={payload.uploads} />}
              {queuePos >= 0 && <span className="queue-badge" role="status">
                Queued · {queuePos + 1} of {followUpRuns?.length}
                {queuePos === 0 && activeRunId && queuedRunId && onSendNow && <button
                  className="send-now-action"
                  onClick={() => onSendNow(activeRunId, queuedRunId)}
                  aria-label="Send now"
                >Send now</button>}
              </span>}
            </article>
          }
          if (kind === "assistant_message" || kind === "assistant_delta" || kind === "assistant_segment") {
            const agentId = String(payload.harnessId ?? session.harnessId)
            const name = String(payload.harnessName ?? harnessNames.get(agentId) ?? agentId)
            return <article key={id} className="message assistant-message" aria-label={name}>
              {agentId !== session.harnessId && <small>{name}</small>}
              <ResponseText sessionId={session.id} media={media} text={text} />
              {kind === "assistant_message" && text && <div className="response-actions">
                <CopyResponse text={text} />
                {item.reasoningTokens && <span>{item.reasoningTokens.toLocaleString()} reasoning token{item.reasoningTokens === 1 ? "" : "s"}</span>}
              </div>}
            </article>
          }
          if (kind === "error") return <ErrorNotice key={id}>{text || "This turn failed. Try again."}</ErrorNotice>
          if (kind === "status") return <p key={id} role="status" className="management-muted">{text || "Run interrupted"}</p>
          return <p key={id} className="management-muted">{text || "Harness switched"}</p>
        })}
        {live && !active && (queued || !streaming) && !compactionStartedAt &&
          <div className="working" role="status"><LoaderCircle size={15} className="spinning" />
            {queued ? "Queued…" : session.status === "allocating" ? "Starting session…" : "Working…"}</div>}
        {compactionStartedAt && <CompactionBanner key={compactionStartedAt} startedAt={compactionStartedAt} />}
        {pending.map(a => <ApprovalRequest key={a.id} approval={a} onDecide={onDecideApproval} yoloAllowed={yoloAllowed} />)}
      </div>
    </div>
    {viewing && <ImageViewer images={images} viewing={viewing} onView={setViewing} onClose={() => setViewing(undefined)} />}
    {showJump && <button className="jump-to-latest" onClick={jump} aria-label="Jump to latest message"><ArrowDown size={16} /></button>}
  </div>
}
