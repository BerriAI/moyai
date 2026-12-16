import React from "react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { ArrowDown, ArrowUpRight, Check, Copy, Download, LoaderCircle } from "lucide-react"
import type { Approval, ComputerMedia, HarnessEntry, Session, SessionEvent } from "@moyai/shared"
import { captureLinks } from "./computerMedia"
import { MessageText } from "./Mention"
import { ApprovalRequest } from "./ApprovalRequest"
import { SessionActivity } from "./SessionActivity"
import { SlackMessage, useSlackThread } from "./SlackThread"
import type { SlackMessageView } from "./slackTimeline"
import { sessionTimeline } from "./sessionTimeline"
import { ErrorNotice } from "./ManagementUI"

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
  return <div className="message-content">
    <ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={captureLinks(sessionId, media)}>{text}</ReactMarkdown>
  </div>
})

function GeneratedImage({ sessionId, name }: { sessionId: string; name: string }) {
  const [failed, setFailed] = React.useState(false)
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/images/${name}`
  if (failed) return <span className="management-muted">Image unavailable</span>
  return <figure className="generated-image">
    <a href={url} target="_blank" rel="noreferrer" aria-label="Open full-size image">
      <img src={url} alt="Generated image" loading="lazy" onError={() => setFailed(true)} />
    </a>
    <a href={url} download={name} className="copy-response"><Download size={15} />Download</a>
  </figure>
}

interface TranscriptProps {
  session: Session
  sessions: Session[]
  events: SessionEvent[]
  approvals: Approval[]
  harnesses: HarnessEntry[]
  media?: ComputerMedia[]
  running: boolean
  onSelectSession: (id: string) => void
  onDecideApproval: (approvalId: string, approved: boolean) => Promise<void>
}

export function Transcript({ session, sessions, events, approvals, harnesses, media, running, onSelectSession, onDecideApproval }: TranscriptProps) {
  const { merged, failed, retry } = useSlackThread(session.id, events)
  const timeline = React.useMemo(() => sessionTimeline(merged), [merged])
  const viewport = React.useRef<HTMLDivElement>(null)
  const follow = React.useRef(true)
  const lastEventId = React.useRef<string | undefined>(undefined)
  const [showJump, setShowJump] = React.useState(false)
  const pending = approvals.filter(a => a.status === "pending")
  const usingTool = timeline.some(item => item.kind === "activity" && !item.finished && item.tools.some(t => t.state === "pending"))
  const last = timeline.at(-1)

  function jump() {
    const node = viewport.current
    if (node) node.scrollTop = node.scrollHeight
    follow.current = true
    setShowJump(false)
  }

  React.useLayoutEffect(() => {
    const latest = events.at(-1)
    const sent = latest?.kind === "user_message" && !latest.payload.source && latest.id !== lastEventId.current
    lastEventId.current = latest?.id
    if (follow.current || sent) jump()
  }, [events, merged, approvals, running])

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
        {failed && <p role="status" className="management-muted">Slack history unavailable. <button onClick={retry}>Retry</button></p>}
        {timeline.map(item => {
          if (item.kind === "activity") return <SessionActivity key={`activity-${item.id}`}
            notes={item.notes} tools={item.tools} reasoningTokens={item.reasoningTokens} running={running && !item.finished} />
          if (item.kind === "image") return <GeneratedImage key={item.id} sessionId={item.sessionId} name={item.name} />
          const { event: { id, kind, payload }, text } = item
          if (kind === "task_started" || kind === "task_result") {
            const taskId = String(payload.taskId)
            return <article key={id} className="message task-message">
              <small>Background task · {String(payload.status ?? "Started")}</small>
              {sessions.some(s => s.id === taskId)
                ? <button onClick={() => onSelectSession(taskId)}>{String(payload.title)} <ArrowUpRight size={14} /></button>
                : <strong>{String(payload.title)}</strong>}
              {text && <ResponseText text={text} sessionId={session.id} media={media} />}
            </article>
          }
          if (kind === "user_message" && payload.slack) return <SlackMessage key={id} message={payload.slack as SlackMessageView} />
          if (kind === "user_message") return <article key={id} className="message user-message" aria-label="You">
            <MessageText text={text} mentions={payload.mentions} />
          </article>
          if (kind === "assistant_message" || kind === "assistant_delta") {
            const agentId = String(payload.harnessId ?? session.harnessId)
            const name = String(payload.harnessName ?? harnesses.find(h => h.id === agentId)?.name ?? agentId)
            return <article key={id} className="message assistant-message" aria-label={name}>
              {agentId !== session.harnessId && <small>{name}</small>}
              <ResponseText sessionId={session.id} media={media} text={text} />
              {kind === "assistant_message" && text && <CopyResponse text={text} />}
            </article>
          }
          if (kind === "error") return <ErrorNotice key={id}>{text || "This turn failed. Try again."}</ErrorNotice>
          if (kind === "status") return <p key={id} role="status" className="management-muted">{text || "Run interrupted"}</p>
          return <p key={id} className="management-muted">{text || "Agent switched"}</p>
        })}
        {running && !usingTool && !pending.length && !(last?.kind === "message" && last.event.kind === "assistant_delta") &&
          <div className="working" role="status"><LoaderCircle size={15} className="spinning" />
            {session.status === "allocating" ? "Starting session…" : "Working…"}</div>}
        {pending.map(a => <ApprovalRequest key={a.id} approval={a} onDecide={onDecideApproval} />)}
      </div>
    </div>
    {showJump && <button className="jump-to-latest" onClick={jump} aria-label="Jump to latest message"><ArrowDown size={16} /></button>}
  </div>
}
