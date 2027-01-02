import React from "react"
import { DropdownMenu } from "radix-ui"
import { MenuTrigger } from "./MenuTrigger"
import { PageBehind } from "./PageBehind"
import { Check, ChevronDown, ChevronRight, Ellipsis, Folder, FolderInput, GitMerge, GitPullRequest, GitPullRequestClosed, Link, Link2, LoaderCircle, Pencil, Pin, Play, Slack, Star, Trash2 } from "lucide-react"
import { canSyncToSlack, readableTitle, type Session, type SessionFolder } from "@moyai/shared"
import { UnseenSessions } from "../desktop"
import { archiveAfterDays, archiveAfterMs, subscribeArchiveAfter } from "../archivePreference"
import { usePhone } from "../phone"
import { sessionPath } from "../sessionRoute"
import { revealSidebarOpen, setSidebarOpen, sidebarOpen, subscribeSidebarOpen } from "../sidebarOpenState"
import { sessionStatus } from "./SessionStatus"
import { IncognitoIcon } from "./Incognito"
import { MuteAction, MutedBell } from "./Notifications"
import { changeNoun, changeNumber } from "./pullRequestState"

const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" })
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" })
const shortDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })

/** "3 minutes ago", "yesterday", "5 days ago": enough to judge recency without a clock. */
export function timeAgo(at: Date, now = Date.now()) {
  const minutes = Math.round((now - at.getTime()) / 60_000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return relative.format(-minutes, "minute")
  const hours = Math.round(minutes / 60)
  if (hours < 24) return relative.format(-hours, "hour")
  const days = Math.round(hours / 24)
  if (days < 7) return relative.format(-days, "day")
  return date.format(at)
}

/** "3m", "2h", "5d": the same recency where a phone row has no room for words. */
export function shortTime(at: Date, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - at.getTime()) / 60_000))
  if (minutes < 1) return "now"
  if (minutes < 60) return `${minutes}m`
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)}h`
  if (minutes < 7 * 24 * 60) return `${Math.round(minutes / 1440)}d`
  return shortDay.format(at)
}

/** One shared minute tick so relative times and the Finished window stay current without new data. */
const clockListeners = new Set<() => void>()
let clockTimer: ReturnType<typeof setInterval> | undefined
let clockNow = Date.now()
let clockHolds = 0
let clockPending = false
function tickClock() {
  if (clockHolds) { clockPending = true; return }
  clockPending = false
  clockNow = Date.now()
  clockListeners.forEach(notify => notify())
}
/** While held (pointer over the list), rows don't relabel or regroup under the cursor; deferred ticks flush on release. */
export function holdClock() {
  clockHolds++
  let released = false
  return () => {
    if (released) return
    released = true
    clockHolds--
    if (!clockHolds && clockPending) tickClock()
  }
}
function subscribeClock(listener: () => void) {
  clockListeners.add(listener)
  clockTimer ??= setInterval(tickClock, 60_000)
  return () => {
    clockListeners.delete(listener)
    if (!clockListeners.size && clockTimer) { clearInterval(clockTimer); clockTimer = undefined }
  }
}
function readClock() {
  // The clock stops with no listeners (e.g. the list swapped for a bot pane), so the first render back reads live.
  // Advancing monotonically at minute granularity keeps repeated reads in one render pass stable,
  // which useSyncExternalStore requires of its snapshot.
  if (!clockListeners.size && !clockHolds) {
    const minute = Math.floor(Date.now() / 60_000) * 60_000
    if (minute > clockNow) clockNow = minute
  }
  return clockNow
}
/** The shared minute clock: one tick for every relative label and time-based grouping, pausable while pointed at. */
export function useMinuteClock() {
  return React.useSyncExternalStore(subscribeClock, readClock, readClock)
}

/** A session that went quiet within this window still reads as freshly finished. */
const FINISHED_WINDOW_MS = 6 * 3600_000

export type RowTone = "working" | "waiting" | "attention" | "failed" | "finished" | "quiet"

/** "Checks back in 4 minutes": a sleeping session with a timer set is not finished. */
function checkInLabel(at: string, now: number) {
  const due = new Date(at)
  const minutes = Math.round((due.getTime() - now) / 60_000)
  if (minutes < 1) return "Checking back"
  if (minutes < 60) return `Checks back ${relative.format(minutes, "minute")}`
  return `Checks back ${due.toDateString() === new Date(now).toDateString() ? time.format(due) : shortDay.format(due)}`
}

/** The one rule behind "Needs you" in the sidebar and on the board: the agent said so with set_needs_you.
    Approvals, failures and blocked goals keep their own labels without counting. Live work and a card marked done win. */
export function needsYou(session: Session): boolean {
  return Boolean(session.needsYou) && session.boardStage !== "done"
    && !["allocating", "running", "archived"].includes(session.status)
}

/** Saving the workspace happens after the agent is done, and can be retried for days, so a saving session
    reads as the state it was in before: failed or idle. */
export function settledStatus({ status, checkpointAfterFailure }: Pick<Session, "status" | "checkpointAfterFailure">): Session["status"] {
  if (status !== "checkpointing") return status
  return checkpointAfterFailure ? "failed" : "idle"
}

/** The picture or video a session last showed, small enough to sit in its row. A video has no still, so it shows a play mark. */
function SessionProof({ sessionId, proof }: { sessionId: string; proof: string }) {
  // A still that fails to load is tried twice more, so a dropped request does not hide it for good.
  const [attempt, setAttempt] = React.useState(0)
  const [missing, setMissing] = React.useState(false)
  React.useEffect(() => {
    if (!missing || attempt >= 2) return
    const timer = setTimeout(() => { setAttempt(attempt + 1); setMissing(false) }, 5000 * (attempt + 1))
    return () => clearTimeout(timer)
  }, [missing, attempt])
  if (missing) return null
  if (/\.(mp4|webm)$/.test(proof)) return <span className="session-proof" aria-hidden><Play size={14} /></span>
  return <span className="session-proof" aria-hidden>
    <img src={`/api/sessions/${encodeURIComponent(sessionId)}/thumbnails/${proof}`} alt="" loading="lazy" decoding="async" key={attempt}
      onError={() => setMissing(true)} />
  </span>
}

const madeNouns = [["pictures", "picture"], ["videos", "video"], ["files", "file"], ["artifacts", "artifact"]] as const
const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`

/**
 * What a finished row says its session made: what it showed, attached or published since it was last asked, as the server counted it.
 * With none of those it names the session's pull requests instead, which merge after the turn that opened them.
 * A row has room for two kinds. `full` names every one, for the row's tooltip.
 */
export function madeLabel({ made, pullRequests }: Pick<Session, "made" | "pullRequests">, full = false): string {
  // No count means the latest turn did not complete, or the row is a teammate's: nothing is called done.
  if (!made) return ""
  const parts = madeNouns.flatMap(([key, noun]) => made[key] ? [counted(made[key], noun)] : [])
  if (parts.length) return full || parts.length <= 2 ? parts.join(", ") : `${parts.slice(0, 2).join(", ")} and more`
  const state = pullRequestState(pullRequests)
  if (!pullRequests || !state || state === "closed") return ""
  const inState = pullRequests.filter(pr => pr.status === state)
  const nouns = new Set(inState.map(pr => changeNoun(pr.repository)))
  // Two hosts at once are "pull requests", as the row's icon already calls them.
  const noun = nouns.size === 1 ? `${[...nouns][0]}s` : "pull requests"
  return `${inState.length === 1 ? noun.slice(0, -1) : `${inState.length} ${noun}`} ${prStates[state].label}`
}

/** One word and a color per row so in-progress, blocked and finished work stand apart at a glance. */
export function rowState(session: Session, sent: Date, now = Date.now()): { tone: RowTone; label: string } {
  return toneAndLabel(session, now, sent)
}

/** The tone alone. Grouping asks it of every session on the list, and a label's relative time is slow to format. */
function rowTone(session: Session, now: number): RowTone {
  return toneAndLabel(session, now).tone
}

/** Without `sent` the labels that format a time are left empty. */
function toneAndLabel(session: Session, now: number, sent?: Date): { tone: RowTone; label: string } {
  const status = settledStatus(session)
  switch (status) {
    case "allocating": return { tone: "working", label: "Working" }
    // While it runs, the row says what the agent is doing right now instead of only that it is busy.
    case "running": return { tone: "working", label: session.activity || "Working" }
    case "waiting_approval": return { tone: "attention", label: "Needs approval" }
    case "failed": return { tone: "failed", label: "Failed" }
    case "archived": return { tone: "quiet", label: "Archived" }
  }
  if (needsYou(session)) return { tone: "attention", label: "Needs you" }
  const goal = session.goal?.state
  if (goal === "blocked") return { tone: "attention", label: goalStateLabel.blocked }
  if (goal === "active" || goal === "verifying") return { tone: "working", label: goalStateLabel[goal] }
  if (goal === "paused") return { tone: "quiet", label: "Goal paused" }
  if (session.checkInAt) return { tone: "waiting", label: sent ? checkInLabel(session.checkInAt, now) : "" }
  const lastActive = Date.parse(session.lastActiveAt)
  // No recorded events means it never ran. A harness-switch fork records a status event on creation,
  // so it only counts once someone has prompted it.
  const ran = session.latestEventSeq > 0 && !(session.linkedFromSessionId && !session.lastUserMessage)
  if (status === "idle" && ran && now - lastActive < FINISHED_WINDOW_MS) {
    const made = madeLabel(session)
    return { tone: "finished", label: made ? `Done · ${made}` : "Finished" }
  }
  return { tone: "quiet", label: sent ? timeAgo(sent, now) : "" }
}

function displayTitle(title: string, slack: boolean, preview: string) {
  const stripped = slack ? title.replace(/^Slack · /, "").replace(/^\*[^*]+\*\s*\[\d{1,2}:\d{2}\s*[AP]M\]\s*/i, "") : title
  // Older automatic titles still hold raw Slack markup and URLs.
  const clean = readableTitle(stripped, 200)
  const message = preview && readableTitle(preview, 200)
  if (message && /^(hi|hey|hello|can (we|you) fix this|why did that fail)[?!. ]*$/i.test(clean)) return message
  return clean || message || title
}

export const goalStateLabel = { active: "Working", verifying: "Verifying", paused: "Paused", blocked: "Needs attention" } as const

/** Sessions still working toward a goal, surfaced like a task list above the history. */
export function goalSessions(sessions: Session[]) {
  return sessions
    .filter((session): session is Session & { goal: NonNullable<Session["goal"]> } =>
      Boolean(session.goal && session.goal.state in goalStateLabel))
    .sort((a, b) => b.goal.updatedAt.localeCompare(a.goal.updatedAt))
}

/** The session at the top of a parent chain. A missing or looping parent ends the walk. */
function rootOf(session: Session, byId: ReadonlyMap<string, Session>) {
  let root = session
  for (const seen = new Set([root.id]); root.parentSessionId; seen.add(root.id)) {
    const parent = byId.get(root.parentSessionId)
    if (!parent || seen.has(parent.id)) break
    root = parent
  }
  return root
}

/**
 * Sessions that belong on the list of personal work. A bot's chat, its tasks and the
 * threads it runs live with the bot, so anything rooted in a bot session is left out.
 * Work a personal session handed to a bot stays, nested under that session. A teammate's
 * session stays too: their bot does not list it for anyone else.
 */
export function personalSessions(sessions: Session[]) {
  const byId = new Map(sessions.map(session => [session.id, session]))
  return sessions.filter(session => {
    if (session.sharedBy) return true
    const root = rootOf(session, byId)
    return !root.botId && !root.isBotChat
  })
}

/** The open session when it is kept off the list above, so it opens beside its bot instead. */
export function botSession(selected: Session | undefined, personal: readonly Session[]) {
  return selected && !personal.includes(selected) ? selected : null
}

/** The bot a session works for. One a bot's session started may not name the bot itself. */
export function sessionBotId(session: Session, sessions: Session[]) {
  return session.botId ?? rootOf(session, new Map(sessions.map(item => [item.id, item]))).botId ?? undefined
}

/** The bot each session works for, left out when it has none. Asking `sessionBotId` about every session
    indexes the whole list once per session, so anything that needs them all reads them here, from one index. */
export function sessionBotIds(sessions: Session[]) {
  const byId = new Map(sessions.map(session => [session.id, session]))
  const bots = new Map<Session, string>()
  for (const session of sessions) {
    const botId = session.botId ?? rootOf(session, byId).botId
    if (botId != null) bots.set(session, botId)
  }
  return bots
}

/** What the left bar lists under a bot: everything it did that is off the personal list, except the chat itself. */
export function botSessions(botId: string | undefined, sessions: Session[]) {
  if (!botId) return []
  const personal = new Set(personalSessions(sessions))
  const bots = sessionBotIds(sessions)
  return sessions.filter(session => !session.isBotChat && !personal.has(session) && bots.get(session) === botId)
}

/** This person's existing chat with a bot. An archived bot cannot start one, but its old chat still opens. */
export function botChat(botId: string, sessions: Session[]) {
  return sessions.find(session => session.isBotChat && session.botId === botId && !session.sharedBy)
}

function historyRow(session: Session, isSlack: boolean) {
  const message = session.lastUserMessage
  const sent = new Date(message?.at ?? session.createdAt)
  const text = message?.text ?? ""
  const title = session.titleEdited ? session.title : displayTitle(session.title, isSlack, text)
  // An automatic title is usually just the beginning of the first message.
  const shown = title.replace(/…$/, "").replace(/\s+/g, " ").trim()
  const preview = text.startsWith(shown) || readableTitle(text, 200).startsWith(shown) ? "" : text
  return { session, isSlack, title, preview, sent, day: date.format(sent), clock: time.format(sent) }
}

type Row = ReturnType<typeof historyRow>

/** The row last built for each session object. Cleaning a title and formatting its times is the slow part of a
    list, a list update keeps the object of every session that did not change, and the sidebar, Home and the
    board all list the same ones. A row also depends on whether its session came from Slack, and one is kept for the last answer. Rows are shared, so nothing may write to one. */
const builtRows = new WeakMap<Session, Row>()

/** What a search looks through on each row, lowercased when the row is built and not again for every key typed. */
const searchText = new WeakMap<Row, string[]>()
const searchTextOf = ({ session, title }: Row) => [session.title, title, session.lastUserMessage?.text ?? ""].map(value => value.toLowerCase())

export function historyRows(sessions: Session[], slack: ReadonlySet<string>) {
  return sessions.map(session => {
    const isSlack = Boolean(session.sharedBy) || slack.has(session.id)
    let row = builtRows.get(session)
    if (row?.isSlack !== isSlack) {
      builtRows.set(session, row = historyRow(session, isSlack))
      searchText.set(row, searchTextOf(row))
    }
    return row
  }).sort((a, b) => b.sent.getTime() - a.sent.getTime() || a.session.id.localeCompare(b.session.id))
}

export function filterHistoryRows(rows: Row[], term: string) {
  return term ? rows.filter(row => (searchText.get(row) ?? searchTextOf(row)).some(value => value.includes(term))) : rows
}

export type OrganizationAction =
  | { kind: "New project" }
  | { kind: "Rename project" | "Delete project"; folder: SessionFolder }
  | { kind: "Rename session" | "Move to project"; session: Session }
  | { kind: "Sync with Slack"; session: Session }

export function SlackSyncAction({ session, isSlack, onAction }: {
  session: Session; isSlack: boolean; onAction(action: OrganizationAction): void
}) {
  if (!canSyncToSlack(session)) return null
  return <DropdownMenu.Item onSelect={() => onAction({ kind: "Sync with Slack", session })}>
    <Slack size={15} />{isSlack ? "View Slack conversation" : "Sync with Slack"}
  </DropdownMenu.Item>
}

function CopyLinkAction({ session }: { session: Session }) {
  const [result, setResult] = React.useState<"copied" | "failed">()
  async function copy() {
    try {
      await navigator.clipboard.writeText(location.origin + sessionPath(session.id))
      setResult("copied")
    } catch { setResult("failed") }
  }
  const label = result === "copied" ? "Link copied" : result === "failed" ? "Couldn’t copy link" : "Copy link"
  // The menu stays open so the item itself can report the result.
  return <>
    <DropdownMenu.Item onSelect={event => { event.preventDefault(); void copy() }}>
      {result === "copied" ? <Check size={15} /> : <Link size={15} />}{label}
    </DropdownMenu.Item>
    <span className="sr-only" role="status">{result && label}</span>
  </>
}

type Actions = {
  selected: string | null
  onOpen(id: string): void
  onDelete(session: Session): void
  onTogglePin(session: Session): void
  /** Clears the agent's ask, so each session goes back to wherever it otherwise belongs. */
  onAcknowledge(sessions: Session[]): void
  onAction(action: OrganizationAction): void
}

function ActionsMenu({ name, children, open: chosen, onOpenChange }: {
  name: string; children: React.ReactNode; open?: boolean; onOpenChange?(open: boolean): void
}) {
  const [own, setOwn] = React.useState(false)
  const open = chosen ?? own
  const change = onOpenChange ?? setOwn
  // Every row has a menu and few are ever opened, so a row starts with only the button. The menu itself is built on first use.
  const [used, setUsed] = React.useState(open)
  if (open && !used) setUsed(true)
  if (!used) return <button type="button" className="session-actions" aria-haspopup="menu" aria-expanded={false} aria-label={`Actions for ${name}`}
    onClick={() => change(true)}
    onKeyDown={event => {
      if (event.key !== "Enter" && event.key !== " " && event.key !== "ArrowDown") return
      event.preventDefault()
      change(true)
    }}><Ellipsis size={16} /></button>
  return <DropdownMenu.Root open={open} onOpenChange={change}>
    <MenuTrigger className="session-actions" aria-label={`Actions for ${name}`}><Ellipsis size={16} /></MenuTrigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content className="menu" align="end" sideOffset={4} collisionPadding={8}>
        {children}
        <PageBehind scrim />
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
}

/** How far a resting finger may drift before a hold counts as a scroll. */
const HOLD_SLOP = 10
/** How long a finger rests before the press is a hold for the row's actions, not a tap. */
const HOLD_MS = 450

/** Press and hold, or right-click, for a row's actions. iOS sends no contextmenu event, so a timer covers touch. */
function useHold(open: () => void) {
  const timer = React.useRef<number>(undefined)
  const fired = React.useRef(false)
  const from = React.useRef<{ x: number; y: number }>(undefined)
  const stop = () => { window.clearTimeout(timer.current); from.current = undefined }
  React.useEffect(() => () => window.clearTimeout(timer.current), [])
  const start = (event: React.TouchEvent) => {
    const touch = event.touches[0]
    fired.current = false
    stop()
    from.current = { x: touch.clientX, y: touch.clientY }
    timer.current = window.setTimeout(() => { fired.current = true; open() }, HOLD_MS)
  }
  const move = (event: React.TouchEvent) => {
    const touch = event.touches[0]
    if (from.current && Math.hypot(touch.clientX - from.current.x, touch.clientY - from.current.y) > HOLD_SLOP) stop()
  }
  return {
    /** Whether the press that is ending opened the menu, so it must not also open the row. */
    held() { const was = fired.current; fired.current = false; return was },
    onTouchStart: start, onTouchMove: move, onTouchEnd: stop, onTouchCancel: stop,
    onContextMenu(event: React.MouseEvent) {
      event.preventDefault()
      // Android sends this during a hold; a mouse or keyboard sends it with no finger down.
      if (from.current) fired.current = true
      open()
    },
  }
}

/**
 * Told when a press on a session's row is about to open it, and when that press is called off, so the session
 * can load ahead of the click. The app sets it while it is mounted.
 */
export const sessionPress: { current: { start: (id: string) => void; cancel: (id: string) => void } | null } = { current: null }

const unseenDot = <span className="session-unseen" role="img" aria-label="Unread update" />

export function UnseenDot({ id }: { id: string }) {
  return React.useContext(UnseenSessions).has(id) ? unseenDot : null
}

// Mirrors GitHub: an open PR wins, then merged, then closed.
export const prStates = {
  open: { Icon: GitPullRequest, label: "open" },
  merged: { Icon: GitMerge, label: "merged" },
  closed: { Icon: GitPullRequestClosed, label: "closed" },
} as const

function pullRequestState(pullRequests: Session["pullRequests"]) {
  if (!pullRequests?.length) return undefined
  if (pullRequests.some(pr => pr.status === "open")) return "open"
  return pullRequests.some(pr => pr.status === "merged") ? "merged" : "closed"
}

function SessionRow({ row, child, nested = [], selected, onOpen, onDelete, onTogglePin, onAcknowledge, onAction }: Actions & {
  row: Row; child?: boolean
  /** Sessions grouped under this row, which can hold it in Needs you. */
  nested?: Row[]
}) {
  const { session, title, preview, isSlack, sent, day, clock } = row
  const asking = [row, ...nested].map(member => member.session).filter(needsYou)
  const showSlackSource = isSlack && !child
  // The shared clock is the row's only time source, so a held clock keeps labels still through unrelated rerenders.
  const now = useMinuteClock()
  const { tone, label } = rowState(session, sent, now)
  const prs = session.pullRequests?.length ?? 0
  const prState = pullRequestState(session.pullRequests)
  const PrIcon = prState ? prStates[prState].Icon : GitPullRequest
  // One pull request is named by its number, so the icon alone says which it is and where it stands.
  const [onlyPr] = session.pullRequests ?? []
  const prLabel = prState && (prs === 1 && onlyPr
    ? `${changeNoun(onlyPr.repository)} ${changeNumber(onlyPr.repository, onlyPr.prNumber)} ${prStates[prState].label}`
    : `${prs} pull requests, ${prStates[prState].label}`)
  const linked = session.linkedFromSessionId && <Link2 size={11} aria-label="Linked session" />
  const phone = usePhone()
  const [menuOpen, setMenuOpen] = React.useState(false)
  const { held, ...touch } = useHold(() => setMenuOpen(true))
  // A mouse press is already a choice. A finger may be starting a scroll or a hold, so a touch counts once it lifts as a tap.
  const pressedAt = React.useRef(0)
  return <div className="sidebar-session" data-tone={tone}>
    <button className="sidebar-session-link" {...(phone && touch)} onClick={() => { if (!held()) onOpen(session.id) }}
      onPointerDown={event => {
        pressedAt.current = event.timeStamp
        if (event.pointerType === "mouse" && event.button === 0) sessionPress.current?.start(session.id)
      }}
      onPointerUp={event => { if (event.pointerType !== "mouse" && event.timeStamp - pressedAt.current < HOLD_MS) sessionPress.current?.start(session.id) }}
      onPointerCancel={() => sessionPress.current?.cancel(session.id)}
      aria-current={selected === session.id ? "page" : undefined}
      title={[session.title, needsYou(session) && session.needsYou, preview, sessionStatus[session.status],
        tone === "finished" && madeLabel(session, true), day, clock].filter(Boolean).join(" · ")}>
      <span className="sidebar-session-heading">
        {child && tone === "working" && <LoaderCircle className="session-spinner" size={13} aria-hidden />}
        <span className="session-title">{title}</span>{linked}
        <MutedBell kind="session" id={session.id} />
        <UnseenDot id={session.id} />
      </span>
      <span className="session-byline">
        <time className="session-state" data-tone={tone} data-short={shortTime(sent, now)} dateTime={session.lastUserMessage?.at ?? session.createdAt}
          aria-label={`${label}. ${session.lastUserMessage ? "Last message" : "Created"} ${day}, ${clock}`}>{label}</time>
        {session.sharedBy && <span className="session-owner" title={`Started by ${session.sharedBy}`}>Started by {session.sharedBy}</span>}
        {prState && <span className="session-prs" data-state={prState} aria-label={prLabel} title={prLabel} role="img" data-count={prs}>
          <PrIcon size={12} aria-hidden />{prs}</span>}
        {session.incognito && !child && <span className="session-source"><IncognitoIcon size={12} aria-label="Incognito" /></span>}
        {showSlackSource && <span className="session-source"><Slack size={12} aria-label="From Slack" /></span>}
      </span>
      {!phone && session.proof && <SessionProof key={session.proof} sessionId={session.id} proof={session.proof} />}
    </button>
    {!phone && asking.length > 0 && <button className="sidebar-session-ack" aria-label={`Acknowledge: ${title}`} title="Acknowledge"
      onClick={() => onAcknowledge(asking)}><Check size={15} aria-hidden /></button>}
    {!phone && <button className="sidebar-session-pin" aria-label={`${session.pinned ? "Unpin" : "Pin"} session: ${session.title}`}
      aria-pressed={session.pinned ?? false} onClick={() => onTogglePin(session)}>
      {/* A filled pin marks the pinned state; the slashed icon read as "not pinned". The label still says Unpin. */}
      {session.pinned ? <Pin size={14} fill="currentColor" /> : <Pin size={14} />}
    </button>}
    <ActionsMenu name={title} open={menuOpen} onOpenChange={setMenuOpen}>
      {phone && asking.length > 0 && <DropdownMenu.Item onSelect={() => onAcknowledge(asking)}><Check size={15} />Acknowledge</DropdownMenu.Item>}
      {phone && <DropdownMenu.Item onSelect={() => onTogglePin(session)}><Pin size={15} />{session.pinned ? "Unpin session" : "Pin session"}</DropdownMenu.Item>}
      <CopyLinkAction session={session} />
      {/* Child sessions never send alerts. */}
      {!session.parentSessionId && <MuteAction kind="session" id={session.id} />}
      {/* Only the owner organizes, renames or deletes a session. */}
      {!session.sharedBy && <>
        <DropdownMenu.Item onSelect={() => onAction({ kind: "Rename session", session })}><Pencil size={15} />Rename session</DropdownMenu.Item>
        <DropdownMenu.Item onSelect={() => onAction({ kind: "Move to project", session })}><FolderInput size={15} />Move to project</DropdownMenu.Item>
        <SlackSyncAction session={session} isSlack={isSlack} onAction={onAction} />
        <DropdownMenu.Item onSelect={() => onDelete(session)}><Trash2 size={15} />Delete session</DropdownMenu.Item>
      </>}
    </ActionsMenu>
  </div>
}

/** Whether one collapsible shows its contents: the user's saved choice, else its default. `showing` names what
    inside reveals it (the open session, a filter's choice); closing it by hand around that holds until it changes. */
function useOpen(key: string, fallback: boolean, showing?: string | null): [open: boolean, toggle: () => void] {
  const read = () => sidebarOpen(key)
  const open = React.useSyncExternalStore(subscribeSidebarOpen, read, read) ?? fallback
  React.useEffect(() => { if (showing) revealSidebarOpen(key, showing) }, [key, showing])
  return [open, () => setSidebarOpen(key, !open, showing)]
}

function FolderGroup({ folder, rows, matches, chosen, onToggleDefault, automationNames, firstRows, ...actions }: Actions & {
  automationNames?: ReadonlyMap<string, string>; firstRows?: number
  folder: SessionFolder; rows: Row[]; onToggleDefault?(folder: SessionFolder): void
  /** Combined filter applied to the project's contents, so a Started by or Where choice narrows here too. */
  matches?(row: Row): boolean
  /** Filtering to this project reveals its section; a later collapse by hand still sticks. */
  chosen?: boolean
}) {
  const unseen = React.useContext(UnseenSessions)
  const active = rows.some(row => row.session.id === actions.selected)
  const [open, toggle] = useOpen(`folder:${folder.id}`, active || Boolean(chosen),
    [chosen && "filter", active && actions.selected].filter(Boolean).join(" "))
  // The header count and unread dot describe what the section will show, mirroring how DayGroups filters families.
  const { recent: families, descendants } = groupFamilies(rows, false, !matches)
  const shown = matches ? families.filter(matches).flatMap(head => [head, ...descendants(head.session.id)]) : rows
  return <>
    <div className="sidebar-session">
      <button className="sidebar-link folder-link" aria-expanded={open} onClick={toggle}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}<Folder size={15} />
        <span title={folder.name}>{folder.name}</span>
        {folder.isDefault && <Star size={12} aria-label="Default project" />}
        <small>{shown.length}</small>
        {!open && shown.some(row => unseen.has(row.session.id)) && unseenDot}
      </button>
      <ActionsMenu name={folder.name}>
        <DropdownMenu.Item onSelect={() => actions.onAction({ kind: "Rename project", folder })}><Pencil size={15} />Rename project</DropdownMenu.Item>
        {onToggleDefault && <DropdownMenu.Item onSelect={() => onToggleDefault(folder)}>
          <Star size={15} />{folder.isDefault ? "Unset default" : "Set as default"}
        </DropdownMenu.Item>}
        <DropdownMenu.Item onSelect={() => actions.onAction({ kind: "Delete project", folder })}><Trash2 size={15} />Delete project</DropdownMenu.Item>
      </ActionsMenu>
    </div>
    {open && <div className="folder-history">
      {shown.length ? <DayGroups rows={rows} unlabeled scope={`folder:${folder.id}`} matches={matches} automationNames={automationNames} firstRows={firstRows} {...actions} />
        : <p>{rows.length ? "Nothing in this project matches the filter." : "Choose “Move to project” on a session to add it here."}</p>}
    </div>}
  </>
}

/** Pinned rows, then the top-level rows below them, with child and related sessions grouped under their family head. */
function groupFamilies(rows: Row[], flat?: boolean, cluster = true) {
  // A child whose parent is not listed stays top-level.
  // Search results stay flat so the displayed order matches the ranked order Enter opens.
  const listed = new Set(rows.map(row => row.session.id))
  const children = new Map<string, Row[]>()
  const recent: Row[] = []
  // Pinned sessions surface in their own group, above the recent list and outside child nesting.
  const pinned: Row[] = []
  // Sessions that touch the same pull request belong together: the most recent one leads the cluster.
  const prHeads = new Map<string, string>()
  const related = new Set<string>()
  // Each top-level row with its place in `recent`, so a row on a shared pull request finds its heads without scanning the list.
  const tops = new Map<string, { row: Row; place: number }>()
  let placed = 0
  for (const row of rows) {
    if (!flat && row.session.pinned && !needsYou(row.session)) {
      pinned.push(row)
      continue
    }
    const parentId = row.session.parentSessionId
    if (!flat && parentId && parentId !== row.session.id && listed.has(parentId)) {
      if (!children.has(parentId)) children.set(parentId, [])
      children.get(parentId)!.push(row)
      continue
    }
    const keys = flat || !cluster ? [] : (row.session.pullRequests ?? []).map(pr => `${pr.repository}#${pr.prNumber}`)
    // The most recent head leads: rows arrive newest first, whatever order the pull requests are listed in.
    const heads = new Set(keys.flatMap(key => prHeads.get(key) ?? []).filter(id => id !== row.session.id))
    // Automation runs only join someone's own session: with each other they stay separate, so each automation's group counts them all.
    const [headId, ...otherHeads] = [...heads].flatMap(id => tops.get(id) ?? [])
      .filter(head => !(row.session.automationId && head.row.session.automationId))
      .sort((a, b) => a.place - b.place).map(head => head.row.session.id)
    if (headId) {
      if (!children.has(headId)) children.set(headId, [])
      // A row linked to several clusters joins them: the other heads, with their rows, move under the first.
      for (const other of otherHeads) {
        const at = recent.findIndex(head => head.session.id === other)
        if (at < 0) continue
        children.get(headId)!.push(...recent.splice(at, 1))
        tops.delete(other)
        related.add(other)
        for (const [key, id] of prHeads) if (id === other) prHeads.set(key, headId)
      }
      children.get(headId)!.push(row)
      related.add(row.session.id)
      // Later sessions on any of this row's pull requests join the same cluster.
      for (const key of keys) if (!prHeads.has(key)) prHeads.set(key, headId)
      continue
    }
    for (const key of keys) if (!prHeads.has(key)) prHeads.set(key, row.session.id)
    tops.set(row.session.id, { row, place: placed++ })
    recent.push(row)
  }
  // Grandchildren flatten into the nearest top-level ancestor's group, one indent deep.
  const descendants = (id: string, seen = new Set<string>()): Row[] => {
    if (seen.has(id)) return []
    seen.add(id)
    return (children.get(id) ?? []).flatMap(row => [row, ...descendants(row.session.id, seen)])
  }
  return { pinned, recent, descendants, related }
}

/** Sessions that need the user leave their pin or folder for the shared list, so "Needs you" there matches the board.
    Pinned sessions leave their folder too. Children follow their nearest such ancestor; everything else is in its
    folder or in Recent. */
function splitFolders(rows: Row[], folders: SessionFolder[]) {
  const byId = new Map(rows.map(row => [row.session.id, row]))
  const branch = (row: Row): "needsYou" | "pinned" | undefined => {
    const seen = new Set<string>()
    let current: Row | undefined = row
    while (current && !seen.has(current.session.id)) {
      if (needsYou(current.session)) return "needsYou"
      if (current.session.pinned) return "pinned"
      seen.add(current.session.id)
      current = current.session.parentSessionId ? byId.get(current.session.parentSessionId) : undefined
    }
    return undefined
  }
  const pinned: Row[] = []
  const groups = new Map(folders.map(folder => [folder.id, [] as Row[]]))
  const recent: Row[] = []
  for (const row of rows) {
    const lifted = branch(row)
    if (lifted) {
      (lifted === "pinned" ? pinned : recent).push(row)
      continue
    }
    const group = row.session.folderId && groups.get(row.session.folderId)
    if (group) group.push(row)
    else recent.push(row)
  }
  return { pinned, groups, recent }
}

/** The sessions the sidebar filter narrows: every family under Recent or a project section, named by the
 * session that started it. Related pull-request sessions stay unclustered here so each one is filterable on its own. */
export function filterableRows(rows: Row[], folders: SessionFolder[]): Row[] {
  const { groups, recent } = splitFolders(rows, folders)
  return [...groups.values(), recent].flatMap(section => groupFamilies(section, false, false).recent)
}

const NO_FOLDERS: SessionFolder[] = []

export function SessionHistory({ rows, folders = NO_FOLDERS, flat, unlabeled, matches, inProject, openFolder, onToggleDefault, automationNames, firstRows, ...actions }: Actions & {
  rows: Row[]; flat?: boolean; folders?: SessionFolder[]
  /** How many rows each list draws before the rest, where a screen shows fewer than usual. */
  firstRows?: number
  /** Current automation names by id, which head each automation's group of runs. */
  automationNames?: ReadonlyMap<string, string>
  /** Leaves out the group heading of a flat list that already has its own. */
  unlabeled?: boolean
  /** Narrows Recent to the families it accepts. Search results ignore it. */
  matches?(row: Row): boolean
  /** The project facet alone, applied per session: pinned rows and nested children from elsewhere step aside. */
  inProject?(row: Row): boolean
  /** The project a filter chose, whose section reveals itself. */
  openFolder?: string
  /** Sets or clears a project as the default for new sessions. */
  onToggleDefault?(folder: SessionFolder): void
}) {
  // The project facet is about where each session is filed, so it narrows per session before families nest:
  // a matching child stands alone when its parent is pinned, filed elsewhere, or filtered out. Search ignores it.
  const shown = React.useMemo(() => !flat && inProject ? rows.filter(inProject) : rows, [rows, flat, inProject])
  // The sections keep their rows between renders, so each regroups only when the list itself changes.
  const split = React.useMemo(() => flat ? undefined : splitFolders(shown, folders), [shown, folders, flat])
  if (!split) return <DayGroups rows={shown} flat unlabeled={unlabeled} firstRows={firstRows} {...actions} />
  const { pinned, groups, recent } = split
  return <>
    {pinned.length > 0 && <DayGroups rows={pinned} automationNames={automationNames} firstRows={firstRows} {...actions} />}
    {folders.map(folder => <FolderGroup key={folder.id} folder={folder} rows={groups.get(folder.id)!} matches={matches}
      chosen={folder.id === openFolder} onToggleDefault={onToggleDefault} automationNames={automationNames} firstRows={firstRows} {...actions} />)}
    <DayGroups rows={recent} matches={matches} automationNames={automationNames} firstRows={firstRows} {...actions} />
  </>
}

/** The rows a list draws before the rest: more than a screen shows. */
const FIRST_ROWS = 20

/** The same for the phone menu, whose rows are taller and start below the places: a phone shows about ten. */
export const PHONE_FIRST_ROWS = 12

/** Long child lists render in pages so hundreds of children don't flood the sidebar. */
const CHILD_PAGE = 20

/** Whether a family shows its rows: an explicit user choice wins; otherwise it stays collapsed unless the open
    session is inside. Live and blocked work shows in the toggle summary and the family's group, not by unfolding. */
export function familyOpen(choice: boolean | undefined, active: boolean) {
  return choice ?? active
}

/** Child groups by parent session id, kept with the sidebar's other open and closed choices so they outlive the list.
    A group that opened on its own stays open for the page; only a toggle by hand is saved. */
const familyChoices = { current: {
  get: (id: string) => sidebarOpen(`family:${id}`),
  set: (id: string, _open: true) => revealSidebarOpen(`family:${id}`),
} }

function ChildGroup({ parent, rows, kind = "child", ...rowProps }: Actions & {
  parent: Row; rows: Row[]; kind?: "child" | "related"
}) {
  const now = useMinuteClock() // The toggle summary follows each row's live state.
  const [, rerender] = React.useReducer((n: number) => n + 1, 0)
  React.useEffect(() => subscribeSidebarOpen(rerender), []) // A choice can also change in another tab.
  const choices = familyChoices
  const unseen = React.useContext(UnseenSessions)
  const active = rows.some(row => row.session.id === rowProps.selected)
  // Families start tucked away so a fan-out doesn't flood the list; the toggle says what is inside.
  const tones = rows.map(row => rowTone(row.session, now))
  const working = tones.filter(tone => tone === "working").length
  const blocked = tones.filter(tone => tone === "attention" || tone === "failed").length
  const asking = rows.filter(row => needsYou(row.session)).length
  // Approvals, failures and blocked goals are stuck without counting as "needs you", so the summary names them apart.
  const stuck = rows.filter((row, index) => (tones[index] === "attention" || tones[index] === "failed") && !needsYou(row.session)).length
  const open = familyOpen(choices.current.get(parent.session.id), active)
  React.useEffect(() => {
    // Auto-expansion sticks: a family never collapses itself when the user opens another session, only on their toggle.
    if (open && choices.current.get(parent.session.id) === undefined) choices.current.set(parent.session.id, true)
  }, [open, parent.session.id])
  // Blocked rows lead so the one child that is stuck is never buried pages deep in a big fan-out.
  const isBlocked = (index: number) => tones[index] === "attention" || tones[index] === "failed"
  const ordered = blocked
    ? [...rows.filter((_, index) => isBlocked(index)), ...rows.filter((_, index) => !isBlocked(index))]
    : rows
  const [limit, setLimit] = React.useState(CHILD_PAGE)
  React.useEffect(() => {
    // Opening a session inside the family overrides an earlier collapse, unless that collapse was around this session.
    if (active && rowProps.selected) revealSidebarOpen(`family:${parent.session.id}`, rowProps.selected)
  }, [active, rowProps.selected, parent.session.id])
  const activeIndex = ordered.findIndex(row => row.session.id === rowProps.selected)
  const shown = ordered.slice(0, Math.max(limit, activeIndex + 1))
  // Clustering is transitive through shared pull requests, so the label claims the link, not one PR.
  const label = `${rows.length} ${kind} session${rows.length === 1 ? "" : "s"}`
    + (kind === "related" ? " · linked PRs" : "")
    + (working ? ` · ${working} working` : "") + (asking ? ` · ${asking} need${asking === 1 ? "s" : ""} you` : "")
    + (stuck ? ` · ${stuck} blocked` : "")
  return <div className="session-children" role="group" aria-label={`${kind === "related" ? "Related" : "Child"} sessions of ${parent.session.title}`}>
    <button className="session-children-toggle" aria-expanded={open}
      onClick={() => setSidebarOpen(`family:${parent.session.id}`, !open, active ? rowProps.selected : undefined)}>
      {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}{label}
      {!open && rows.some(row => unseen.has(row.session.id)) && unseenDot}
    </button>
    {open && shown.map(childRow => <SessionRow key={childRow.session.id} row={childRow} child {...rowProps} />)}
    {open && shown.length < rows.length &&
      <button className="session-children-toggle" onClick={() => setLimit(shown.length + CHILD_PAGE)}>
        Show {Math.min(CHILD_PAGE, rows.length - shown.length)} more of {rows.length - shown.length}
      </button>}
  </div>
}

/** Long-quiet work the UI tucks away everywhere: archived by status, or idle with no timer past the
    configured window (Settings → Auto-archive after; a quiet family leaves Recent for the closed Archive section). */
export function autoArchived(session: Session, now = Date.now(), afterMs = archiveAfterMs()) {
  if (session.status === "archived") return true
  if (session.pinned || afterMs === null) return false
  return rowTone(session, now) === "quiet" && now - Date.parse(session.lastActiveAt) > afterMs
}

/** A turn paused on an approval is still in progress, as on the board. */
function inProgress({ session }: Row, now: number) {
  return session.status === "waiting_approval" || rowTone(session, now) === "working"
}

/** Families with work running and nothing waiting on the user, wherever the list files them. */
export function workingFamilies(rows: Row[], now = Date.now()) {
  const { pinned, recent, descendants } = groupFamilies(rows)
  return [...pinned, ...recent].map(row => [row, ...descendants(row.session.id)])
    .filter(family => !family.some(member => needsYou(member.session)) && family.some(member => inProgress(member, now)))
}

/** One automation's runs within a section. Opening a run inside reveals the group; a later collapse by hand sticks. */
function AutomationGroup({ name, count, openKey, startOpen, selected, unread, children }: {
  name: string; count: number; openKey: string; startOpen: boolean; selected?: string; unread: boolean; children: React.ReactNode
}) {
  const [open, toggle] = useOpen(openKey, startOpen || Boolean(selected), selected)
  return <>
    <div className="sidebar-session">
      <button className="sidebar-session-link" aria-expanded={open} title={name} onClick={toggle}>
        <span className="sidebar-session-heading automation-heading">
          <span className="session-title">{name}</span><small>{count}</small>
          {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
          {!open && unread && unseenDot}
        </span>
      </button>
    </div>
    {open && <div className="session-children" role="group" aria-label={`Runs of ${name}`}>{children}</div>}
  </>
}

/** One labelled section of the list. Search results have their own choice, so a closed Recent cannot hide them.
    A closed section draws none of its rows: the Archive can hold every session a person ever started. */
function Section({ label, count, flat, children }: { label: string; count: number; flat?: boolean; children(): React.ReactNode }) {
  // The Archive starts closed: long-inactive families are kept, not shown.
  const [open, toggle] = useOpen(`group:${flat ? "Search" : label}`, label !== "Archive")
  return <details className="session-day" data-group={label} open={open}
    // The browser has already toggled; an event that only echoes a render changes nothing.
    onToggle={event => { if (event.currentTarget.open !== open) toggle() }}>
    <summary>{label}<small>{count}</small><ChevronDown size={12} aria-hidden /></summary>
    {open && children()}
  </details>
}

function DayGroups({ rows, flat, unlabeled, scope, matches, automationNames, firstRows = FIRST_ROWS, ...rowProps }: Actions & {
  rows: Row[]; flat?: boolean; unlabeled?: boolean; matches?(row: Row): boolean; automationNames?: ReadonlyMap<string, string>; firstRows?: number
  /** Names an unlabeled list, such as a project's, so its groups keep their own open or closed choices. */
  scope?: string
}) {
  const now = useMinuteClock() // A family moves between groups as its state changes, on the shared clock.
  const unseen = React.useContext(UnseenSessions)
  const archiveAfter = React.useSyncExternalStore(subscribeArchiveAfter, archiveAfterDays, archiveAfterDays) // Regroup when the window changes.
  const { selected } = rowProps
  // Grouping reads every session on the list, the closed Archive included, so it is redone only for a new list,
  // minute, selection, unread set or archive window, and not each time the page around the list renders.
  const { pinned, recent, descendants, related, asking, working, rest, archived } = React.useMemo(() => {
    // While a filter is active, related pull-request sessions stay unclustered so each match shows on its own.
    const { pinned, recent: families, descendants, related } = groupFamilies(rows, flat, !matches)
    // A family is judged by the session that started it, so a child follows its parent in or out.
    const recent = matches ? families.filter(matches) : families
    // Families that need the user and live families lead so the list answers "what needs me?" before "what happened?".
    const asking: Row[] = []
    const working: Row[] = []
    const rest: Row[] = []
    const archived: Row[] = []
    for (const row of recent) {
      // Nested work counts too: a quiet head whose child needs the user or is running surfaces with it.
      const family = flat || unlabeled ? [] : [row, ...descendants(row.session.id)]
      if (family.some(member => needsYou(member.session))) asking.push(row)
      else if (family.some(member => inProgress(member, now))) working.push(row)
      // A family whose work ended long ago archives itself, children and all, so Recent stays short.
      // The open session or an unread update keeps a family out of the Archive; a timer or recent activity keeps a member live.
      else if (family.length && !family.some(member => member.session.id === selected || unseen.has(member.session.id))
        && family.every(member => autoArchived(member.session, now))) archived.push(row)
      else rest.push(row)
    }
    return { pinned, recent, descendants, related, asking, working, rest, archived }
  // autoArchived reads the archive window itself, so the window is listed for a change of it to regroup.
  }, [rows, flat, unlabeled, matches, now, unseen, selected, archiveAfter])
  // A deleted automation is no longer listed, but its runs were titled after it. Agents can retitle a run, so any run may hold the name.
  const automationName = (id: string) => automationNames?.get(id)
    ?? rows.find(row => row.session.automationId === id && row.session.title.startsWith("[Auto] "))?.session.title.slice("[Auto] ".length)
    ?? "Automation"
  const groups: [string, Row[]][] = [
    ...(pinned.length ? [["Pinned", pinned] as [string, Row[]]] : []),
    ...(asking.length ? [["Needs you", asking] as [string, Row[]]] : []),
    ...(working.length ? [["Working", working] as [string, Row[]]] : []),
    ...(rest.length ? [["Recent", rest] as [string, Row[]]] : []),
    ...(archived.length ? [["Archive", archived] as [string, Row[]]] : []),
  ]
  const family = (row: Row) => {
    const nested = descendants(row.session.id)
    return <React.Fragment key={row.session.id}>
      <SessionRow row={row} nested={nested} child={flat && Boolean(row.session.parentSessionId)} {...rowProps} />
      {nested.length > 0 && <ChildGroup parent={row} rows={nested}
        kind={nested.every(item => related.has(item.session.id)) ? "related" : "child"} {...rowProps} />}
    </React.Fragment>
  }
  // A run that leads someone's own session on the same pull request stays out, so that session is not tucked away with it.
  const automationOf = (row: Row) => flat || descendants(row.session.id).some(member => related.has(member.session.id) && !member.session.automationId)
    ? undefined : row.session.automationId
  // A long list draws its first screenful at once and the rest right after, so opening it is not held up by rows out of view.
  let room = React.useDeferredValue(Infinity, firstRows)
  const take = (items: Row[]) => {
    const drawn = Math.min(items.length, room)
    room -= drawn
    return drawn
  }
  /** Lists the first `drawn` families in order, gathering an automation's repeated runs where its newest one sits. */
  const list = (items: Row[], drawn: number, section = scope, startOpen = false) => {
    const runs = new Map<string, Row[]>()
    for (const row of items) {
      const id = automationOf(row)
      if (!id) continue
      if (!runs.has(id)) runs.set(id, [])
      runs.get(id)!.push(row)
    }
    return items.slice(0, drawn).map(row => {
      const id = automationOf(row)
      const group = id ? runs.get(id)! : []
      if (!id || group.length < 2) return family(row)
      if (group[0] !== row) return null
      const members = group.flatMap(run => [run, ...descendants(run.session.id)]).map(member => member.session.id)
      return <AutomationGroup key={`automation:${id}`} name={automationName(id)} count={group.length}
        // One automation can have a group in several sections at once, each opened or closed on its own.
        openKey={`automation:${id}:${section}`} startOpen={startOpen}
        selected={members.find(member => member === rowProps.selected)} unread={members.some(member => unseen.has(member))}>
        {group.map(run => family({ ...run, title: run.title.replace(/^\[Auto\] /, "") }))}
      </AutomationGroup>
    })
  }
  if (unlabeled) return <>{list([...pinned, ...recent], take([...pinned, ...recent]))}</>
  return <>{groups.map(([label, items]) => {
    // A closed section draws nothing until it is opened, and then all of it, so it takes no share of the first screenful.
    const open = sidebarOpen(`group:${flat ? "Search" : label}`) ?? label !== "Archive"
    const drawn = open ? take(items) : items.length
    return <Section key={label} label={label} count={items.length} flat={flat}>
      {/* Repeated runs only tuck away once they are history: what needs the user, is running or was pinned stays in view. */}
      {() => list(items, drawn, label, label !== "Recent" && label !== "Archive")}
    </Section>
  })}</>
}
