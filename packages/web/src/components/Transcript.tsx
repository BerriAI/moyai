import React from "react"
import { ArrowDown, Check, ChevronRight, Copy, Download, FileText, Globe, LoaderCircle, PartyPopper } from "lucide-react"
import type { Approval, Bot, ComputerMedia, HarnessEntry, MediaCheer, MediaCheers, Session, SessionEventKind } from "@moyai/shared"
import { captureLinks } from "./computerMedia"
import { UploadedFiles } from "./Attachment"
import { ImagePreview } from "./ImagePreview"
import { Markdown } from "./Markdown"
import { StreamingMarkdown } from "./StreamingMarkdown"
import { MessageText } from "./Mention"
import { ApprovalRequest } from "./ApprovalRequest"
import { Disclosure, SessionActivity, type OpenFile } from "./SessionActivity"
import { TaskNotice, taskDuration } from "./TaskNotice"
import { SlackMessage } from "./SlackThread"
import type { SlackMessageView } from "./slackTimeline"
import { selectLiveActivity, type SessionTimeline } from "./sessionTimeline"
import { firstKeptRow, hasOtherSpeakers, stoppedReplies, transcriptRows, type HeadingRow, type TranscriptRow, type WorkRow } from "./transcriptRows"
import { BotAvatar } from "./BotAvatar"
import { ErrorNotice } from "./ManagementUI"
import mark from "../assets/moyai-mark-184.png"
import { Button } from "@/components/ui/button"
import { linkedArtifact, tabHref, workspaceTab, type ArtifactTab } from "./artifactTabs"
import { InlineArtifact, type ArtifactCache } from "./Artifacts"
import { eventSlot, registerEvent, type EventSlot, type TranscriptView } from "./transcriptEvent"
import { EARLIER_ROWS, LATEST_ROWS, nextStep } from "./historySteps"
import { useTranscriptTiming } from "../timing"
import { Initials } from "../brand"
import { cheerLine } from "./mediaCheers"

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

// Built once: a long conversation stamps every message, and making a formatter costs far more than using one.
const clock: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" }
const timeToday = new Intl.DateTimeFormat([], clock)
const timeThisYear = new Intl.DateTimeFormat([], { month: "short", day: "numeric", ...clock })
const timeEarlier = new Intl.DateTimeFormat([], { month: "short", day: "numeric", year: "numeric", ...clock })

/** When a message was sent, shown on hover. Its space is always reserved, so it never moves the text. */
function MessageTime({ at }: { at: string }) {
  const date = new Date(at)
  if (Number.isNaN(date.valueOf())) return null
  const now = new Date()
  const format = date.toDateString() === now.toDateString() ? timeToday
    : date.getFullYear() === now.getFullYear() ? timeThisYear : timeEarlier
  return <time className="message-time" dateTime={date.toISOString()}>{format.format(date)}</time>
}

// Avoid parsing the entire Markdown history on every streaming update.
const ResponseText = React.memo(function ResponseText({ text, sessionId, media, finished, streaming }: {
  text: string; sessionId: string; media?: ComputerMedia[]
  /** A finished reply keeps its parsed form for the next time the conversation opens. One still streaming changes with every word. */
  finished: boolean
  /** More text can still arrive, so the blocks already complete are not parsed again with each addition. */
  streaming: boolean
}) {
  // One function for as long as it reads the same media: the parts of a streaming reply are redrawn when it changes.
  const links = React.useMemo(() => captureLinks(sessionId, media), [sessionId, media])
  if (streaming) return <StreamingMarkdown text={text} urlTransform={links} />
  return <Markdown text={text} mentions urlTransform={links}
    reuse={finished ? [sessionId, ...(media ?? []).map(item => item.id)].join(" ") : undefined} />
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

function MoyaiByline() {
  return <span className="moyai-byline">
    <span className="speaker-avatar"><img src={mark} width={20} height={20} alt="" /></span><strong>Moyai</strong>
  </span>
}

/** Who sent a bot chat message and when, under the day when it changes. */
function MessageHeading({ row, name, bot }: { row: HeadingRow; name: string; bot?: Bot }) {
  const date = new Date(row.at)
  const now = new Date()
  const isDay = (daysAgo: number) => date.toDateString() === new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).toDateString()
  return <>
    {row.newDay && <div className="message-day">{isDay(0) ? "Today" : isDay(1) ? "Yesterday" : date.toLocaleDateString([], {
      weekday: "long", month: "short", day: "numeric", year: date.getFullYear() === now.getFullYear() ? undefined : "numeric" })}</div>}
    {!row.prompt && <div className="message-heading">{bot && <BotAvatar bot={bot} />}<strong>{name}</strong>
      <span><time dateTime={row.at}>{date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time>{row.scheduled && " · Scheduled"}</span></div>}
  </>
}

function WorkingFor({ startedAt }: { startedAt: string }) {
  const [now, setNow] = React.useState(() => new Date().toISOString())
  React.useEffect(() => {
    const timer = setInterval(() => setNow(new Date().toISOString()), 1000)
    return () => clearInterval(timer)
  }, [])
  // The browser's clock can run behind the server's.
  return <span>Working for {taskDuration(startedAt, now) ?? "0s"}</span>
}

/** The steps an opened turn draws at once, about two screens of them, and how many each later step adds. */
const TURN_STEPS = 40

/** A long turn can hold hundreds of steps. The first ones show with the tap and the rest follow without holding up the next touch. */
function TurnSteps({ items, draw }: { items: WorkRow["items"]; draw: (item: TranscriptRow, index: number, items: TranscriptRow[]) => React.ReactNode }) {
  const [shown, setShown] = React.useState(TURN_STEPS)
  React.useEffect(() => {
    if (shown < items.length) React.startTransition(() => setShown(count => count + TURN_STEPS))
  }, [shown, items.length])
  return <div className="turn-steps">{(shown < items.length ? items.slice(0, shown) : items).map(draw)}</div>
}

function TurnWork({ row, draw }: { row: WorkRow; draw: React.ComponentProps<typeof TurnSteps>["draw"] }) {
  if (!row.items.length) return <div className="turn-work">{row.byline && <MoyaiByline />}<WorkingFor startedAt={row.startedAt!} /></div>
  const duration = row.endedAt && taskDuration(row.startedAt, row.endedAt)
  return <Disclosure className="turn-work"
    summary={<>{row.byline && <MoyaiByline />}<span>{duration ? `Worked for ${duration}` : "Worked"}</span><ChevronRight size={14} aria-hidden /></>}>
    {() => <TurnSteps items={row.items} draw={draw} />}
  </Disclosure>
}

/** How a row tells the conversation it changed height after it was drawn, and by how much. */
type KeepPlace = (row: Element, grew: number) => void
const Place = React.createContext<React.RefObject<KeepPlace> | undefined>(undefined)

/** A shared video fetches nothing until it is within a screen of the view. One far up in history would
 * otherwise start downloading as soon as it is drawn, alongside the conversation being opened. */
function SharedVideo({ url, label, onError }: { url: string; label: string; onError: () => void }) {
  const place = React.useContext(Place)
  const video = React.useRef<HTMLVideoElement>(null)
  const [near, setNear] = React.useState(false)
  // How tall the video is drawn while its own size is not known yet. Unset once that size has been accounted for.
  const drawn = React.useRef<number>(undefined)
  React.useEffect(() => {
    const node = video.current
    if (near || !node) return
    const load = () => {
      drawn.current = node.getBoundingClientRect().height
      setNear(true)
    }
    if (typeof IntersectionObserver === "undefined") return load()
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) load() },
      { root: node.closest(".transcript"), rootMargin: "100% 0px" })
    observer.observe(node)
    return () => observer.disconnect()
  }, [near])
  // The video takes its real height once its size arrives, and the conversation has to hear of it once.
  React.useEffect(() => {
    const node = video.current
    if (!near || !node || drawn.current === undefined || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => {
      const height = node.getBoundingClientRect().height
      // Hidden along with the conversation: the change is accounted for when it is drawn again.
      if (!height) return
      if (node.readyState < node.HAVE_METADATA) { drawn.current = height; return }
      // Drawn while hidden, its earlier height is not known. The conversation still hears that it changed.
      if (height !== drawn.current) place?.current(node, drawn.current ? height - drawn.current : 0)
      drawn.current = undefined
      observer.disconnect()
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [near, place])
  return <video ref={video} src={url} controls preload={near ? "metadata" : "none"} playsInline aria-label={label} onError={onError} />
}

/** What a picture or video needs to be cheered: who cheers it now, who is reading, and how to change the reader's own cheer. */
type Cheering = { cheers: MediaCheer[]; reader?: string; change: (cheered: boolean) => Promise<void> }

// One quiet control beside Download. A person cheers once, and the same control takes the cheer back.
function CheerButton({ cheers, reader, change }: Cheering) {
  const mine = cheers.some(cheer => cheer.userId === reader)
  const [saving, setSaving] = React.useState(false)
  const [failed, setFailed] = React.useState<string>()
  // A slow save shows progress in place of the icon: nothing for 200ms, then kept at least 300ms so it does not flash.
  const [slow, setSlow] = React.useState(false)
  const slowSince = React.useRef(0)
  React.useEffect(() => {
    const timer = saving ? window.setTimeout(() => { slowSince.current = Date.now(); setSlow(true) }, 200)
      : window.setTimeout(() => setSlow(false), Math.max(0, 300 - (Date.now() - slowSince.current)))
    return () => window.clearTimeout(timer)
  }, [saving])
  const toggle = async () => {
    if (saving) return
    setSaving(true)
    setFailed(undefined)
    try { await change(!mine) }
    catch { setFailed(mine ? "Couldn’t take back your cheer. Try again." : "Couldn’t cheer. Try again.") }
    finally { setSaving(false) }
  }
  // Kept focusable while it saves, so a keyboard user is still on it when the answer lands.
  return <>
    <button type="button" className="copy-response media-cheer" aria-pressed={mine} aria-disabled={saving || undefined}
      title={mine ? "Take back your cheer" : "Cheer this"} onClick={toggle}>
      {slow ? <LoaderCircle size={15} className="spinning" aria-hidden /> : <PartyPopper size={15} aria-hidden />}{mine ? "Cheered" : "Cheer"}
    </button>
    <span role="status" className="media-cheer-failed">{failed}</span>
  </>
}

// Who cheered, under the figure's actions. Nothing is drawn until someone has.
function CheerLine({ cheers, reader }: Pick<Cheering, "cheers" | "reader">) {
  const place = React.useContext(Place)
  const line = React.useRef<HTMLParagraphElement>(null)
  const was = React.useRef<number>(undefined)
  const shown = cheers.length > 0
  // The line arrives while the page is open, and the conversation has to hear that the row grew. A line that was
  // there when the row was first drawn is part of the row's own height.
  React.useLayoutEffect(() => {
    const height = line.current?.getBoundingClientRect().height ?? 0
    const before = was.current
    was.current = height
    if (before !== undefined && line.current && height !== before) place?.current(line.current, height - before)
  }, [shown, place])
  if (!shown) return null
  const { named, names, everyone } = cheerLine(cheers, reader)
  return <p ref={line} className="media-cheers" title={everyone}>
    <span className="media-cheer-faces">{named.map(cheer => <Initials key={cheer.userId} name={cheer.name} />)}</span>
    <span className="media-cheer-names">{names}</span><span>{" cheered"}</span>
  </p>
}

// An image or video the agent showed in chat: a relay-generated image, or a file shared with send_file.
function SharedMedia({ url, kind, filename, text, label = filename, cheering }: {
  url: string; kind: "image" | "video"; filename: string; text?: string; label?: string; cheering?: Cheering
}) {
  const place = React.useContext(Place)
  const [failed, setFailed] = React.useState(false)
  const shown = React.useRef<HTMLElement>(null)
  const notice = React.useRef<HTMLSpanElement>(null)
  // How tall it was drawn when it failed. The short notice that takes its place changes the page by the difference.
  const was = React.useRef<number>(undefined)
  const fail = () => {
    was.current = shown.current?.getBoundingClientRect().height
    setFailed(true)
  }
  React.useLayoutEffect(() => {
    const node = notice.current, before = was.current
    if (!node || before === undefined) return
    // Told once: coming back to a conversation that was left for another page runs this again.
    was.current = undefined
    const height = node.getBoundingClientRect().height
    // Failing while the conversation is hidden leaves nothing to measure.
    if (before && height) place?.current(node, height - before)
  }, [failed, place])
  if (failed) return <span ref={notice} className="management-muted">{kind === "video" ? "Video" : "Image"} unavailable</span>
  return <figure ref={shown} className="generated-image">
    {kind === "video"
      ? <SharedVideo url={url} label={label} onError={fail} />
      : <ImagePreview src={url} name={filename}>
        <img src={url} alt={label} loading="lazy" onError={fail} />
      </ImagePreview>}
    {text && <figcaption>{text}</figcaption>}
    <div className="media-actions">
      <a href={url} download={filename} className="copy-response"><Download size={15} />Download</a>
      {cheering && <CheerButton {...cheering} />}
    </div>
    {cheering && <CheerLine cheers={cheering.cheers} reader={cheering.reader} />}
  </figure>
}

type MessageRow = Extract<TranscriptRow, { kind: "message" }>
const row = <Kind extends TranscriptRow["kind"]>(kind: Kind) =>
  (item: TranscriptRow): item is Extract<TranscriptRow, { kind: Kind }> => item.kind === kind
const message = (...kinds: SessionEventKind[]) =>
  (item: TranscriptRow): item is MessageRow => item.kind === "message" && (!kinds.length || kinds.includes(item.event.kind))

/** Renderers that draw a row from the row and the view alone. Such a row keeps its element while neither changes. */
const alone = new WeakSet<object>()

function event<Row extends TranscriptRow>(id: string, match: EventSlot<Row>["match"], component: EventSlot<Row>["component"], keep = true) {
  registerEvent({ id, match, component })
  if (keep) alone.add(component)
}

// The built-in rows. Headings, bylines and a turn's work are made anew with each list of rows, and pages read
// the rows next to them, so those four are drawn every time. The newest renderer that matches a row draws it,
// so a renderer for any message comes before the ones for a kind of message, and a Slack message after the
// plain one it is a kind of.
event("heading", row("heading"), ({ row, view: { bot, session } }) => <MessageHeading row={row} name={bot?.name ?? session.title} bot={bot} />, false)
event("byline", row("byline"), () => <MoyaiByline />, false)
event("work", row("work"), ({ row, view }) => <TurnWork row={row} draw={view.render} />, false)
event("activity", row("activity"), ({ row: item, view: { active, running, onOpenFile } }) => <SessionActivity
  active={item === active} thinking={item.thinking} tools={item.tools} omitted={item.omitted} thought={item.thought} plan={item.plan}
  reasoningTokens={item.reasoningTokens} running={running && !item.finished} onOpenFile={onOpenFile} />)
// A file is cheered in the session that holds it, and only where that session has cheering at all.
const none: MediaCheer[] = []
function cheering({ session, cheers, reader, onCheer }: TranscriptView, sessionId: string, name: string): Cheering | undefined {
  if (!cheers || !onCheer || sessionId !== session.id) return undefined
  return { cheers: cheers[name] ?? none, reader, change: cheered => onCheer(name, cheered) }
}
event("image", row("image"), ({ row: item, view }) => <SharedMedia kind="image" filename={item.name} label="Generated image"
  url={`/api/sessions/${encodeURIComponent(item.sessionId)}/images/${item.name}`} cheering={cheering(view, item.sessionId, item.name)} />)
event("media", row("media"), ({ row: item, view }) => <SharedMedia kind={item.file.kind} filename={item.file.filename}
  text={item.file.text} url={`/api/sessions/${encodeURIComponent(item.sessionId)}/media/${item.file.name}`}
  cheering={cheering(view, item.sessionId, item.file.name)} />)
event("artifact", row("artifact"), ({ row: item, view: { onOpenTab } }) => <Button type="button" size="sm" variant="outline"
  className="publication-chip" title={item.artifact.name} onClick={event => onOpenTab({ kind: "artifact", ...item.artifact }, event.currentTarget)}>
  <FileText size={15} /><span>{item.artifact.name}</span>
</Button>)
event("page", row("page"), ({ row: item, index, rows, view: { artifactCache, openArtifact, onOpenArtifact } }) => {
  // Pages next to each other share one grid, drawn by the first.
  if (rows[index - 1]?.kind === "page") return null
  const end = rows.findIndex((next, at) => at > index && next.kind !== "page")
  const pages = rows.slice(index, end < 0 ? undefined : end).filter(row("page"))
  return <div className="inline-artifacts">
    {pages.map(page => <InlineArtifact key={page.artifactId + page.id} id={page.artifactId} version={page.id} cache={artifactCache}
      selected={page.artifactId === openArtifact} open={() => onOpenArtifact(page.artifactId)} />)}
  </div>
}, false)
event("preview", row("preview"), ({ row: item, view: { session, onOpenTab } }) => {
  // A preview opens the live sandbox, which stays with the session owner.
  if (session.sharedBy) return <p className="management-muted">Preview · {item.preview.name}</p>
  const tab = { kind: "preview" as const, ...item.preview }
  return <Button asChild size="sm" variant="outline" className="publication-chip">
    <a href={tabHref(session.id, tab)} title={`Open preview · ${item.preview.name}`} onClick={event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      event.preventDefault()
      onOpenTab(tab, event.currentTarget)
    }}><Globe size={15} /><span>Open preview · {item.preview.name}</span></a>
  </Button>
})
event("notice", message(), ({ row: { text } }) => <p className="management-muted">{text || "Harness switched"}</p>)
event("status", message("status"), ({ row: { text } }) => <p role="status" className="management-muted">{text || "Run interrupted"}</p>)
event("error", message("error"), ({ row: { text } }) => <ErrorNotice>{text || "This turn failed. Try again."}</ErrorNotice>)
event("assistant", message("assistant_message", "assistant_delta", "assistant_segment"), ({ row: item, view: { session, media, harnessNames, stopped } }) => {
  const { event, event: { id, kind, payload }, text } = item
  const agentId = String(payload.harnessId ?? session.harnessId)
  const name = String(payload.harnessName ?? harnessNames.get(agentId) ?? agentId)
  return <article className="message assistant-message" aria-label={name}>
    {agentId !== session.harnessId && <small>{name}</small>}
    <ResponseText sessionId={session.id} media={media} text={text} finished={kind === "assistant_message"} streaming={kind === "assistant_delta"} />
    {kind === "assistant_message" && text && item.reasoningTokens && <span className="response-reasoning">
      {item.reasoningTokens.toLocaleString()} reasoning token{item.reasoningTokens === 1 ? "" : "s"}
    </span>}
    {(kind === "assistant_message" || stopped.has(id)) && text && <div className="response-actions">
      <CopyResponse text={text} /><MessageTime at={event.createdAt} />
    </div>}
  </article>
})
event("user", message("user_message"), ({ row: { event, event: { payload }, text }, view: { session, followUpRuns, activeRunId, onSendNow } }) => {
  const queuedRunId = event.runId
  const author = session.sharedBy
  const queuePos = followUpRuns && queuedRunId ? followUpRuns.findIndex(r => r.id === queuedRunId) : -1
  return <article className={author ? "message shared-message" : "message user-message"} aria-label={author ?? "You"} tabIndex={0}>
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
    {queuePos < 0 && <MessageTime at={event.createdAt} />}
  </article>
})
event("slack", (item): item is MessageRow => message("user_message")(item) && Boolean(item.event.payload.slack),
  ({ row: { event: { payload } }, view: { session } }) => <SlackMessage sessionId={session.id} message={payload.slack as SlackMessageView} />)
// What was said in a voice call, read back as the messages it was: the person's words and the voice's replies.
event("spoken", message("talk_turn"), ({ row: { event, text }, view: { session, media } }) => {
  // The call was the session owner's, so someone it is shared with sees their name on it, as on a typed message.
  const author = session.sharedBy
  if (event.payload.role === "user") return <article className={author ? "message shared-message" : "message user-message"} aria-label={`${author ?? "You"}, spoken`} tabIndex={0}>
    {author && <strong>{author}</strong>}
    <MessageText text={text} mentions={undefined} />
    <MessageTime at={event.createdAt} />
  </article>
  // The voice is not the coding agent, and is named so its words are not taken for the agent's answer.
  return <article className="message assistant-message" aria-label="Moyai voice">
    <small>Moyai voice</small>
    <ResponseText sessionId={session.id} media={media} text={text} finished streaming={false} />
    <div className="response-actions"><CopyResponse text={text} /><MessageTime at={event.createdAt} /></div>
  </article>
})
event("task", message("task_started", "task_result"), ({ row: { event, taskStartedAt }, view: { sessions, onSelectSession } }) => {
  const taskId = String(event.payload.taskId)
  return <TaskNotice event={event} startedAt={taskStartedAt}
    onOpen={sessions.some(s => s.id === taskId) ? () => onSelectSession(taskId) : undefined} />
})

function rowKey(item: TranscriptRow) {
  if (item.kind === "message") return item.event.id
  if (item.kind === "page") return `pages-${item.artifactId}`
  return item.kind === "heading" || item.kind === "byline" || item.kind === "work" || item.kind === "activity" ? `${item.kind}-${item.id}` : item.id
}

/**
 * Runs `read` just before React changes the page, while it still shows what the reader sees. No hook runs then.
 * Only a draw in which one of `when` changed counts: reading the page's sizes makes the browser lay it out, and a
 * draw that changes nothing in the conversation should not pay for that.
 */
class BeforeDraw extends React.Component<{ read: () => void; when: unknown[] }> {
  getSnapshotBeforeUpdate(before: { when: unknown[] }) {
    if (before.when.some((value, index) => value !== this.props.when[index])) this.props.read()
    return null
  }
  componentDidUpdate() {}
  render() { return null }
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
  /** Who cheered each picture or video. Absent where the session has no cheering, and then none is drawn. */
  cheers?: MediaCheers
  /** Who is reading, to tell their own cheer from the others. */
  reader?: string
  onCheer?: (name: string, cheered: boolean) => Promise<void>
  onOpenTab: (tab: ArtifactTab, opener: HTMLElement) => void
  openArtifact?: string
  onOpenArtifact: (id: string) => void
  bot?: Bot
  /** Everything loaded so far is on screen. Earlier history is only read after that. */
  onDrawn?: () => void
}

export function Transcript({ session, sessions, timeline, approvals, harnesses, media, running, queued = false, followUpRuns, activeRunId, compactionStartedAt, onSelectSession, onDecideApproval, onSendNow, onOpenTab, openArtifact, onOpenArtifact, bot, onDrawn, yoloAllowed = true, cheers, reader, onCheer }: TranscriptProps) {
  const { items, lastUserMessageId, latestSeq } = timeline
  const shared = Boolean(session.sharedBy) || hasOtherSpeakers(items)
  // Other people in the chat already get names of their own.
  const headings = session.isBotChat === true && !shared
  const rows = React.useMemo(() => transcriptRows(timeline, { shared, headings, activeRunId: running && !queued ? activeRunId : undefined }),
    [timeline, shared, headings, running, queued, activeRunId])
  const stopped = React.useMemo(() => stoppedReplies(timeline), [timeline])
  // Opening a long conversation draws its latest rows at once, since those are the ones on screen.
  // The history above them follows in steps that yield to touches and typing.
  const [skipped, setSkipped] = React.useState(() => Math.max(0, rows.length - LATEST_ROWS))
  const step = React.useRef({ rows: LATEST_ROWS, began: 0 })
  React.useEffect(() => {
    if (skipped) React.startTransition(() => setSkipped(count => Math.max(0, count - step.current.rows)))
  }, [skipped])
  useTranscriptTiming(session.id, rows.length, skipped, lastUserMessageId, shared)
  let start = skipped ? Math.min(skipped, Math.max(0, rows.length - LATEST_ROWS)) : 0
  // History can also arrive while the conversation is open, as a Slack thread does once it is read. Whatever then
  // lands above the rows already drawn is held back from this draw and joins the steps, so a long thread never
  // arrives as one block.
  const before = React.useRef<{ rows: number; shown: TranscriptRow[] }>({ rows: rows.length, shown: [] })
  let held = false
  if (rows.length > before.current.rows) {
    const kept = firstKeptRow(before.current.shown, rows, rowKey)
    const above = kept < 0 ? Math.max(0, rows.length - LATEST_ROWS) : kept
    // Even one row is held back: a step is what keeps the place of a reader who scrolled up.
    held = above > start
    if (held) start = above
  }
  // Pages next to each other share one grid, so the drawn part never starts inside such a run: a grid that
  // gained earlier pages would be drawn anew.
  while (start > 0 && rows[start].kind === "page" && rows[start - 1].kind === "page") start--
  const shown = start ? rows.slice(start) : rows
  React.useLayoutEffect(() => {
    before.current = { rows: rows.length, shown }
    if (held) setSkipped(start)
  })
  // Reading earlier history competes with drawing what is already here, so it is asked for only once that is done.
  // What counts is where this draw started: rows held back can still all be drawn, when a run of pages reaches the top.
  const drawnAll = React.useRef(onDrawn)
  React.useLayoutEffect(() => { drawnAll.current = onDrawn })
  React.useEffect(() => {
    if (!start) drawnAll.current?.()
  }, [start, rows])
  const harnessNames = React.useMemo(() => new Map(harnesses.map(h => [h.id, h.name])), [harnesses])
  const viewport = React.useRef<HTMLDivElement>(null)
  const follow = React.useRef(true)
  const previousUserMessageId = React.useRef<string | undefined>(undefined)
  const shownThrough = React.useRef(0)
  const [showJump, setShowJump] = React.useState(false)
  const pending = approvals.filter(a => a.status === "pending")
  const [artifactCache] = React.useState<ArtifactCache>(() => new Map())
  // A published page can land while its tool is still running. Keep that activity live.
  // So can something said in a voice call, which is no part of the agent's turn.
  const last = items.filter(item => item.kind !== "page" && !(item.kind === "message" && item.event.kind === "talk_turn")).at(-1)
  const live = running && !pending.length
  const active = selectLiveActivity(last, live, queued, compactionStartedAt)
  const streaming = last?.kind === "message" && last.event.kind === "assistant_delta"

  // Stable, so typing in the composer does not redraw every activity.
  const openTab = React.useRef(onOpenTab)
  React.useLayoutEffect(() => { openTab.current = onOpenTab })
  const openFile = React.useCallback<OpenFile>((file, opener) => openTab.current(workspaceTab(file), opener), [])
  // The handlers as they are now, read when one is used, so a row drawn earlier never calls an old one.
  const latest = React.useRef({ onSelectSession, onSendNow, onCheer })
  React.useLayoutEffect(() => { latest.current = { onSelectSession, onSendNow, onCheer } })
  const [handlers] = React.useState(() => ({
    onOpenTab: (tab: ArtifactTab, opener: HTMLElement) => openTab.current(tab, opener),
    onSelectSession: (id: string) => latest.current.onSelectSession(id),
    onSendNow: (running: string, queued: string) => latest.current.onSendNow?.(running, queued),
    onCheer: async (name: string, cheered: boolean) => { await latest.current.onCheer?.(name, cheered) },
  }))
  // The computer is polled while a session runs and hands over a new list each time. The same captures keep the
  // list already in use, so a poll alone draws nothing again.
  const captured = JSON.stringify(media)
  const captures = React.useMemo(() => media, [captured])

  // A row that reads the same as last time keeps the element it was drawn with, so React passes over it: a reply
  // streaming in below does not draw the history above it again on every chunk. `around` is everything in the
  // view that a row can read and that is not a handler. Any change there draws every row anew.
  const around = [session, sessions, captures, bot, harnessNames, running, activeRunId, Boolean(onSendNow),
    followUpRuns?.map(run => run.id).join(" "), openArtifact, new Date().toDateString(), cheers, reader, Boolean(onCheer)]
  const drawn = React.useRef<{ around: unknown[]; rows: WeakMap<TranscriptRow, { node: React.ReactNode; by: unknown; live: boolean; stopped: boolean }> }>(undefined)
  if (!drawn.current || drawn.current.around.some((value, index) => value !== around[index])) drawn.current = { around, rows: new WeakMap() }
  // Held by this render's rows, so a turn that draws its steps later still files them with the view they were drawn from.
  const keptRows = drawn.current.rows

  // Where the view last rested on the latest message. A page that grows under it leaves it short of the end
  // without the reader having moved, so they count as having scrolled up only once the view is above this.
  const landed = React.useRef(Infinity)
  // Where the view was last put or found, and how tall it was. Anything else means the reader has scrolled since,
  // or the room for the conversation changed, even if the browser has not said so yet.
  const seen = React.useRef({ top: 0, height: 0 })
  function jump() {
    const node = viewport.current
    if (node) {
      node.scrollTop = node.scrollHeight
      // A hidden conversation has no height, and so nowhere to rest.
      landed.current = node.clientHeight ? node.scrollTop : Infinity
      seen.current = { top: node.scrollTop, height: node.clientHeight }
    }
    follow.current = true
    setShowJump(false)
  }

  // Earlier history arriving above must not move what is being read, and not every browser holds the place itself.
  // The first row drawn so far marks the place: history lands above it and nothing else does, so however far
  // it moved on screen is how far the view has to follow.
  const body = React.useRef<HTMLDivElement>(null)
  const place = React.useRef<{ row: Element; top: number }>(undefined)
  React.useLayoutEffect(() => { step.current.began = performance.now() }, [skipped])
  // Measured from the conversation's own box. The page around it can move it without drawing it again, as a notice
  // closing above it does, and that must not be taken for history arriving.
  const offset = (row: Element) => row.getBoundingClientRect().top - (viewport.current?.getBoundingClientRect().top ?? 0)
  const loading = React.useRef(false)
  const mark = () => {
    const row = loading.current ? body.current?.firstElementChild : undefined
    place.current = row ? { row, top: offset(row) } : undefined
  }
  // The browser reports a scroll some time after it happened, and a step of history, a streamed word or a picture
  // loading can come in between. So the view is also looked at just before it is acted on: a reader who has moved
  // is no longer following and is held where they are now, and a view that only lost room to the composer stays on
  // the latest message. It returns whether the reader scrolled. Moves the transcript made itself do not count.
  function moved(node: HTMLDivElement) {
    const { top, height } = seen.current
    // A hidden conversation has no height, and reads as resting at the end wherever the reader left it.
    if (!node.clientHeight || node.scrollTop === top && node.clientHeight === height) return false
    // Losing or gaining room never moves the view up short of the end, and moves it down by no more than the room
    // itself. Anything else is the reader, even a small move up while the keyboard opens.
    if (follow.current && node.scrollTop >= top - 1 && node.scrollTop - top <= Math.abs(node.clientHeight - height)) {
      jump()
      return false
    }
    seen.current = { top: node.scrollTop, height: node.clientHeight }
    mark()
    // The view rests where it is while it is at the end, or was resting and has not moved up. Moving up is
    // leaving, even by a little: a reply that keeps growing would otherwise pull a slow drag back before it
    // got clear, and again each time the finger wobbled. Dense screens lose a pixel or two to rounding.
    const atEnd = node.scrollHeight - node.scrollTop - node.clientHeight <= 2
    landed.current = atEnd || node.scrollTop >= landed.current - 1 ? node.scrollTop : Infinity
    follow.current = landed.current !== Infinity
    return true
  }
  React.useLayoutEffect(() => {
    const node = viewport.current
    const held = place.current
    if (node && held?.row.isConnected && !follow.current) {
      node.scrollTop += offset(held.row) - held.top
      seen.current = { top: node.scrollTop, height: node.clientHeight }
    }
  }, [skipped])

  React.useLayoutEffect(() => {
    const changed = lastUserMessageId && lastUserMessageId !== previousUserMessageId.current
    // Earlier history can hold the reader's last message when the part loaded first had none. Only a message
    // newer than everything shown before was just sent.
    const sent = changed && items.some(item => item.kind === "message" && item.event.id === lastUserMessageId && item.event.seq > shownThrough.current)
    previousUserMessageId.current = lastUserMessageId
    shownThrough.current = latestSeq
    if (follow.current || sent) jump()
  }, [items, lastUserMessageId, latestSeq, approvals, running, skipped])

  // The place is marked once and kept while history arrives. Marking it again after every step would add each
  // step's rounding to the last, and the line being read would creep.
  React.useLayoutEffect(() => {
    loading.current = skipped > 0
    if (!skipped || !place.current?.row.isConnected) mark()
  })
  // By now the step's rows are laid out: keeping the view in place just read where they ended up.
  React.useLayoutEffect(() => {
    step.current.rows = nextStep(step.current.rows, performance.now() - step.current.began)
  }, [skipped])

  // The composer growing or the keyboard opening takes room from the conversation without any scroll.
  React.useEffect(() => {
    const node = viewport.current
    if (!node || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => {
      moved(node)
      setShowJump(!follow.current)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  // A row that changes height after it is drawn, such as a video whose size has just arrived, would push the latest
  // message out of view, or move what a reader further up is reading where the browser does not hold their place.
  const keepPlace = React.useRef<KeepPlace>(() => {})
  React.useLayoutEffect(() => {
    keepPlace.current = (row, grew) => {
      const node = viewport.current
      // A hidden conversation has no height to measure against.
      if (!node?.clientHeight) return
      if (follow.current) return jump()
      const held = getComputedStyle(node).overflowAnchor === "auto"
      // Only a row that ended above the view pushes what is being read. One that reaches into it is being looked at.
      const box = row.getBoundingClientRect()
      if (!held && box.top + box.height - grew <= node.getBoundingClientRect().top) node.scrollTop += grew
      // Whoever moved the view, the first row drawn moved with it, and history arriving above is measured from where it sits.
      mark()
    }
  })

  // Modified clicks keep the browser's own behavior, such as opening a new tab.
  function followArtifact(event: React.MouseEvent<HTMLElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    const href = (event.target as Element).closest("a")?.getAttribute("href")
    const id = href && linkedArtifact(href, location.origin)
    if (!id) return
    event.preventDefault()
    onOpenArtifact(id)
  }

  const view: TranscriptView = {
    session, sessions, bot, media: captures, running, active, activeRunId, followUpRuns, harnessNames, stopped, artifactCache, openArtifact,
    render: renderRow, onOpenFile: openFile, onOpenTab: handlers.onOpenTab, onOpenArtifact, onSelectSession: handlers.onSelectSession,
    onSendNow: onSendNow && handlers.onSendNow, cheers, reader, onCheer: onCheer && handlers.onCheer,
  }
  function renderRow(item: TranscriptRow, index: number, items: TranscriptRow[]): React.ReactNode {
    const Row = eventSlot(item)?.component
    if (!Row) return undefined
    const draw = () => <Row key={rowKey(item)} row={item} index={index} rows={items} view={view} />
    if (!alone.has(Row)) return draw()
    // Besides `around`, a row reads whether it is the live activity and whether it is the reply a stopped turn ended on.
    const live = item === active
    const isStopped = item.kind === "message" && stopped.has(item.event.id)
    const kept = keptRows.get(item)
    if (kept && kept.by === Row && kept.live === live && kept.stopped === isStopped) return kept.node
    const node = draw()
    keptRows.set(item, { node, by: Row, live, stopped: isStopped })
    return node
  }

  const waiting = live && !active && (queued || !streaming) && !compactionStartedAt
  return <div className="transcript-wrap">
    <div className="transcript" role="region" aria-label="Conversation" tabIndex={0} ref={viewport}
      onScroll={event => {
        moved(event.currentTarget)
        setShowJump(!follow.current)
      }}>
      <div ref={body} className={shared ? "transcript-body shared-transcript" : headings ? "transcript-body bot-transcript" : "transcript-body"} onClick={followArtifact} onLoadCapture={event => {
        if (!(event.target instanceof HTMLImageElement) || !viewport.current) return
        // A picture can finish loading between a scroll and the browser reporting it.
        moved(viewport.current)
        if (follow.current) jump()
      }} onLoadedMetadataCapture={() => {
        // A video on screen takes its real height now, and following it at once keeps the latest message in view.
        // A hidden conversation has no height to follow, and is put right when it is drawn again.
        if (follow.current && viewport.current?.clientHeight) jump()
      }}>
        <BeforeDraw read={() => { if (viewport.current) moved(viewport.current) }} when={[items, lastUserMessageId, approvals, running, skipped]} />
        <Place value={keepPlace}>{shown.map(renderRow)}</Place>
        {waiting && shared && last?.kind === "message" && last.event.kind === "user_message" && <MoyaiByline />}
        {waiting &&
          <div className="working" role="status"><LoaderCircle size={15} className="spinning" />
            {queued ? "Queued…" : session.status === "allocating" ? "Starting session…" : "Working…"}</div>}
        {compactionStartedAt && <CompactionBanner key={compactionStartedAt} startedAt={compactionStartedAt} />}
        {pending.map(a => <ApprovalRequest key={a.id} approval={a} onDecide={onDecideApproval} yoloAllowed={yoloAllowed} />)}
      </div>
    </div>
    {showJump && <button className="jump-to-latest" onClick={jump} aria-label="Jump to latest message"><ArrowDown size={16} /></button>}
  </div>
}
