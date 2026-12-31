import React from "react"
import { DropdownMenu } from "radix-ui"
import { Archive, ArchiveRestore, Check, ChevronDown, ChevronRight, Ellipsis, Folder, FolderInput, GitMerge, GitPullRequest, GitPullRequestClosed, Link, Link2, LoaderCircle, Pencil, Pin, Slack, Star, Trash2 } from "lucide-react"
import { canSyncToSlack, readableTitle, type Session, type SessionFolder } from "@moyai/shared"
import { UnseenSessions } from "../desktop"
import { archiveAfterDays, archiveAfterMs, subscribeArchiveAfter } from "../archivePreference"
import { archiveChoice, archivedSessionsVersion, setSessionsArchived, subscribeArchivedSessions } from "../archivedSessions"
import { usePhone } from "../phone"
import { sessionPath } from "../sessionRoute"
import { sessionStatus } from "./SessionStatus"
import { IncognitoIcon } from "./Incognito"
import { MuteAction, MutedBell } from "./Notifications"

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

/** One word and a color per row so in-progress, blocked and finished work stand apart at a glance. */
export function rowState(session: Session, sent: Date, now = Date.now()): { tone: RowTone; label: string } {
  const status = settledStatus(session)
  switch (status) {
    case "allocating": case "running": return { tone: "working", label: "Working" }
    case "waiting_approval": return { tone: "attention", label: "Needs approval" }
    case "failed": return { tone: "failed", label: "Failed" }
    case "archived": return { tone: "quiet", label: "Archived" }
  }
  if (needsYou(session)) return { tone: "attention", label: "Needs you" }
  const goal = session.goal?.state
  if (goal === "blocked") return { tone: "attention", label: goalStateLabel.blocked }
  if (goal === "active" || goal === "verifying") return { tone: "working", label: goalStateLabel[goal] }
  if (goal === "paused") return { tone: "quiet", label: "Goal paused" }
  if (session.checkInAt) return { tone: "waiting", label: checkInLabel(session.checkInAt, now) }
  const lastActive = Date.parse(session.lastActiveAt)
  // No recorded events means it never ran. A harness-switch fork records a status event on creation,
  // so it only counts once someone has prompted it.
  const ran = session.latestEventSeq > 0 && !(session.linkedFromSessionId && !session.lastUserMessage)
  if (status === "idle" && ran && now - lastActive < FINISHED_WINDOW_MS) return { tone: "finished", label: "Finished" }
  return { tone: "quiet", label: timeAgo(sent, now) }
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

/** What the left bar lists under a bot: everything it did that is off the personal list, except the chat itself. */
export function botSessions(botId: string | undefined, sessions: Session[]) {
  if (!botId) return []
  const personal = new Set(personalSessions(sessions))
  return sessions.filter(session => !session.isBotChat && !personal.has(session) && sessionBotId(session, sessions) === botId)
}

/** This person's existing chat with a bot. An archived bot cannot start one, but its old chat still opens. */
export function botChat(botId: string, sessions: Session[]) {
  return sessions.find(session => session.isBotChat && session.botId === botId && !session.sharedBy)
}

export function historyRows(sessions: Session[], slack: ReadonlySet<string>) {
  return sessions.map(session => {
    const message = session.lastUserMessage
    const sent = new Date(message?.at ?? session.createdAt)
    const isSlack = Boolean(session.sharedBy) || slack.has(session.id)
    const text = message?.text ?? ""
    const title = session.titleEdited ? session.title : displayTitle(session.title, isSlack, text)
    // An automatic title is usually just the beginning of the first message.
    const shown = title.replace(/…$/, "").replace(/\s+/g, " ").trim()
    const preview = text.startsWith(shown) || readableTitle(text, 200).startsWith(shown) ? "" : text
    return { session, isSlack, title, preview, sent, day: date.format(sent), clock: time.format(sent) }
  }).sort((a, b) => b.sent.getTime() - a.sent.getTime() || a.session.id.localeCompare(b.session.id))
}

type Row = ReturnType<typeof historyRows>[number]

export function filterHistoryRows(rows: Row[], term: string) {
  return term ? rows.filter(({ session, title }) =>
    [session.title, title, session.lastUserMessage?.text ?? ""].some(value => value.toLowerCase().includes(term))) : rows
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

type Point = { x: number; y: number }

function ActionsMenu({ name, children, open, onOpenChange, at, returnFocus }: {
  name: string; children: React.ReactNode; open?: boolean; onOpenChange?(open: boolean): void
  /** Opens the menu at this point of the viewport, from a right-click or hold, in place of the three-dot button. */
  at?: Point
  /** Takes focus back when a menu opened at a point closes, since that menu has no button of its own. */
  returnFocus?(): void
}) {
  return <DropdownMenu.Root open={open} onOpenChange={onOpenChange}>
    {at
      ? <DropdownMenu.Trigger className="session-menu-anchor" style={{ left: at.x, top: at.y }} tabIndex={-1} aria-hidden />
      : <DropdownMenu.Trigger className="session-actions" aria-label={`Actions for ${name}`}><Ellipsis size={16} /></DropdownMenu.Trigger>}
    <DropdownMenu.Portal>
      {/* The point has no name to lend the menu, so the menu carries its own. */}
      <DropdownMenu.Content className="menu" align={at ? "start" : "end"} sideOffset={at ? 0 : 4} collisionPadding={8}
        {...(at && { "aria-label": `Actions for ${name}`, "aria-labelledby": undefined })}
        onCloseAutoFocus={at && (event => { event.preventDefault(); returnFocus?.() })}>
        {children}
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
}

/** How far a resting finger may drift before a hold counts as a scroll. */
const HOLD_SLOP = 10

/** Press and hold, or right-click, for a row's actions. iOS sends no contextmenu event, so a timer covers touch. */
function useHold(open: (at: Point) => void) {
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
    const at = { x: touch.clientX, y: touch.clientY }
    timer.current = window.setTimeout(() => { fired.current = true; open(at) }, 450)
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
      // The menu is a portal, so a right-click inside it bubbles here through React without being on the row.
      if (!event.currentTarget.contains(event.target as Node)) return
      event.preventDefault()
      // Android sends this during a hold; a mouse or keyboard sends it with no finger down.
      if (from.current) fired.current = true
      // The keyboard's menu key reports no pointer position, so the menu opens on the row itself.
      const box = event.currentTarget.getBoundingClientRect()
      open(event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : { x: box.left + 24, y: box.bottom })
    },
  }
}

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

function SessionRow({ row, child, nested = [], archived, selected, onOpen, onDelete, onTogglePin, onAcknowledge, onAction }: Actions & {
  row: Row; child?: boolean
  /** Sessions grouped under this row, which can hold it in Needs you. */
  nested?: Row[]
  /** Whether this family sits in the Archive. Unset where a row cannot be filed by hand: a pinned, busy or nested one. */
  archived?: boolean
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
  const linked = session.linkedFromSessionId && <Link2 size={11} aria-label="Linked session" />
  const phone = usePhone()
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [menuAt, setMenuAt] = React.useState<Point>({ x: 0, y: 0 })
  const link = React.useRef<HTMLButtonElement>(null)
  const { held, onContextMenu, ...touch } = useHold(at => { setMenuAt(at); setMenuOpen(true) })
  // Filing a family moves its children with it, as the Archive does on its own.
  const file = archived === undefined ? undefined
    : () => setSessionsArchived([row, ...nested].map(member => member.session), !archived)
  const fileLabel = archived ? "Move out of Archive" : "Archive session"
  const FileIcon = archived ? ArchiveRestore : Archive
  return <div className="sidebar-session" data-tone={tone} onContextMenu={phone ? undefined : onContextMenu}>
    <button className="sidebar-session-link" ref={link} {...touch} {...(phone && { onContextMenu })} onClick={() => { if (!held()) onOpen(session.id) }}
      aria-current={selected === session.id ? "page" : undefined}
      title={[session.title, needsYou(session) && session.needsYou, preview, sessionStatus[session.status], day, clock].filter(Boolean).join(" · ")}>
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
        {prState && <span className="session-prs" data-state={prState}
          aria-label={`${prs} pull request${prs === 1 ? "" : "s"}, ${prStates[prState].label}`}>
          <PrIcon size={12} aria-hidden />{prs}</span>}
        {session.incognito && !child && <span className="session-source"><IncognitoIcon size={12} aria-label="Incognito" /></span>}
        {showSlackSource && <span className="session-source"><Slack size={12} aria-label="From Slack" /></span>}
      </span>
    </button>
    {!phone && asking.length > 0 && <button className="sidebar-session-ack" aria-label={`Acknowledge: ${title}`} title="Acknowledge"
      onClick={() => onAcknowledge(asking)}><Check size={15} aria-hidden /></button>}
    {!phone && <button className="sidebar-session-pin" aria-label={`${session.pinned ? "Unpin" : "Pin"} session: ${session.title}`}
      aria-pressed={session.pinned ?? false} onClick={() => onTogglePin(session)}>
      {/* A filled pin marks the pinned state; the slashed icon read as "not pinned". The label still says Unpin. */}
      {session.pinned ? <Pin size={14} fill="currentColor" /> : <Pin size={14} />}
    </button>}
    {!phone && file && <button className="sidebar-session-archive" aria-label={`${fileLabel}: ${session.title}`} title={fileLabel} onClick={file}>
      <FileIcon size={14} aria-hidden />
    </button>}
    {/* A wide screen has no three-dot button: right-click or hold the row, or press the menu key on it. A phone keeps its button on the open row. */}
    <ActionsMenu name={title} open={menuOpen} onOpenChange={setMenuOpen} at={phone ? undefined : menuAt} returnFocus={() => link.current?.focus()}>
      {phone && asking.length > 0 && <DropdownMenu.Item onSelect={() => onAcknowledge(asking)}><Check size={15} />Acknowledge</DropdownMenu.Item>}
      {phone && <DropdownMenu.Item onSelect={() => onTogglePin(session)}><Pin size={15} />{session.pinned ? "Unpin session" : "Pin session"}</DropdownMenu.Item>}
      {phone && file && <DropdownMenu.Item onSelect={file}><FileIcon size={15} />{fileLabel}</DropdownMenu.Item>}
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

function FolderGroup({ folder, rows, matches, chosen, onToggleDefault, automationNames, ...actions }: Actions & {
  automationNames?: ReadonlyMap<string, string>
  folder: SessionFolder; rows: Row[]; onToggleDefault?(folder: SessionFolder): void
  /** Combined filter applied to the project's contents, so a Started by or Where choice narrows here too. */
  matches?(row: Row): boolean
  /** Filtering to this project reveals its section; a later collapse by hand still sticks. */
  chosen?: boolean
}) {
  const unseen = React.useContext(UnseenSessions)
  const active = rows.some(row => row.session.id === actions.selected)
  const [open, setOpen] = React.useState(active || Boolean(chosen))
  React.useEffect(() => { if (active) setOpen(true) }, [active, actions.selected])
  React.useEffect(() => { if (chosen) setOpen(true) }, [chosen])
  // The header count and unread dot describe what the section will show, mirroring how DayGroups filters families.
  const { recent: families, descendants } = groupFamilies(rows, false, !matches)
  const shown = matches ? families.filter(matches).flatMap(head => [head, ...descendants(head.session.id)]) : rows
  return <>
    <div className="sidebar-session">
      <button className="sidebar-link folder-link" aria-expanded={open} onClick={() => setOpen(!open)}>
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
      {shown.length ? <DayGroups rows={rows} unlabeled matches={matches} automationNames={automationNames} {...actions} />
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
    const [headId, ...otherHeads] = heads.size ? recent.flatMap(head =>
      heads.has(head.session.id) && !(row.session.automationId && head.session.automationId) ? [head.session.id] : []) : []
    if (headId) {
      if (!children.has(headId)) children.set(headId, [])
      // A row linked to several clusters joins them: the other heads, with their rows, move under the first.
      for (const other of otherHeads) {
        const at = recent.findIndex(head => head.session.id === other)
        if (at < 0) continue
        children.get(headId)!.push(...recent.splice(at, 1))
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

export function SessionHistory({ rows, folders = [], flat, unlabeled, matches, inProject, openFolder, onToggleDefault, automationNames, ...actions }: Actions & {
  rows: Row[]; flat?: boolean; folders?: SessionFolder[]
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
  const shown = !flat && inProject ? rows.filter(inProject) : rows
  if (flat) return <DayGroups rows={shown} flat unlabeled={unlabeled} {...actions} />
  const { pinned, groups, recent } = splitFolders(shown, folders)
  return <>
    {pinned.length > 0 && <DayGroups rows={pinned} automationNames={automationNames} {...actions} />}
    {folders.map(folder => <FolderGroup key={folder.id} folder={folder} rows={groups.get(folder.id)!} matches={matches}
      chosen={folder.id === openFolder} onToggleDefault={onToggleDefault} automationNames={automationNames} {...actions} />)}
    <DayGroups rows={recent} matches={matches} automationNames={automationNames} {...actions} />
  </>
}

/** Small families stay expanded; larger ones start collapsed unless the open session is inside. */
const AUTO_OPEN_CHILDREN = 3
/** Long child lists render in pages so hundreds of children don't flood the sidebar. */
const CHILD_PAGE = 20

/** Whether a family shows its rows: an explicit user choice wins; blocked work always surfaces, however big the family. */
export function familyOpen(choice: boolean | undefined, active: boolean, working: number, blocked: number, size: number) {
  return choice ?? (active || blocked > 0 || (working > 0 && size <= AUTO_OPEN_CHILDREN))
}

function ChildGroup({ parent, rows, kind = "child", openChoices, ...rowProps }: Actions & {
  parent: Row; rows: Row[]; kind?: "child" | "related"
  /** User toggle choices, held by the list so they survive the family moving between groups. */
  openChoices?: React.MutableRefObject<Map<string, boolean>>
}) {
  const now = useMinuteClock() // The toggle summary and auto-expansion follow each row's live state.
  const [, rerender] = React.useReducer((n: number) => n + 1, 0)
  const localChoices = React.useRef(new Map<string, boolean>())
  const choices = openChoices ?? localChoices
  const unseen = React.useContext(UnseenSessions)
  const active = rows.some(row => row.session.id === rowProps.selected)
  // Finished and idle families tuck away so a big fan-out doesn't flood the list;
  // a small family with live or blocked work stays visible, expanding when the work turns live later.
  const tones = rows.map(row => rowState(row.session, row.sent, now).tone)
  const working = tones.filter(tone => tone === "working").length
  const blocked = tones.filter(tone => tone === "attention" || tone === "failed").length
  const asking = rows.filter(row => needsYou(row.session)).length
  const open = familyOpen(choices.current.get(parent.session.id), active, working, blocked, rows.length)
  React.useEffect(() => {
    // Auto-expansion sticks: a family never collapses itself when its work goes quiet, only on the user's toggle.
    if (open && choices.current.get(parent.session.id) === undefined) choices.current.set(parent.session.id, true)
  }, [open, parent.session.id])
  // Blocked rows lead so the one child that is stuck is never buried pages deep in a big fan-out.
  const isBlocked = (index: number) => tones[index] === "attention" || tones[index] === "failed"
  const ordered = blocked
    ? [...rows.filter((_, index) => isBlocked(index)), ...rows.filter((_, index) => !isBlocked(index))]
    : rows
  const [limit, setLimit] = React.useState(CHILD_PAGE)
  React.useEffect(() => {
    // Opening a session inside the family overrides an earlier collapse.
    if (active && choices.current.get(parent.session.id) === false) {
      choices.current.delete(parent.session.id)
      rerender()
    }
  }, [active, rowProps.selected])
  const activeIndex = ordered.findIndex(row => row.session.id === rowProps.selected)
  const shown = ordered.slice(0, Math.max(limit, activeIndex + 1))
  // Clustering is transitive through shared pull requests, so the label claims the link, not one PR.
  const label = `${rows.length} ${kind} session${rows.length === 1 ? "" : "s"}`
    + (kind === "related" ? " · linked PRs" : "")
    + (working ? ` · ${working} working` : "") + (asking ? ` · ${asking} need${asking === 1 ? "s" : ""} you` : "")
  return <div className="session-children" role="group" aria-label={`${kind === "related" ? "Related" : "Child"} sessions of ${parent.session.title}`}>
    <button className="session-children-toggle" aria-expanded={open}
      onClick={() => { choices.current.set(parent.session.id, !open); rerender() }}>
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

/** Work the UI tucks away everywhere: archived by status, filed by hand, or idle with no timer past the
    configured window (Settings → Auto-archive after; a quiet family leaves Recent for the closed Archive section). */
export function autoArchived(session: Session, sent: Date, now = Date.now(), afterMs = archiveAfterMs()) {
  if (session.status === "archived") return true
  if (session.pinned) return false
  // A choice made by hand, either way, outranks the window until the session is active again.
  const filed = archiveChoice(session)
  if (filed !== undefined) return filed
  if (afterMs === null) return false
  return rowState(session, sent, now).tone === "quiet" && now - Date.parse(session.lastActiveAt) > afterMs
}

/** A turn paused on an approval is still in progress, as on the board. */
function inProgress({ session, sent }: Row, now: number) {
  return session.status === "waiting_approval" || rowState(session, sent, now).tone === "working"
}

/** Families with work running and nothing waiting on the user, wherever the list files them. */
export function workingFamilies(rows: Row[], now = Date.now()) {
  const { pinned, recent, descendants } = groupFamilies(rows)
  return [...pinned, ...recent].map(row => [row, ...descendants(row.session.id)])
    .filter(family => !family.some(member => needsYou(member.session)) && family.some(member => inProgress(member, now)))
}

/** One automation's runs within a section. Opening a run inside reveals the group; a later collapse by hand sticks. */
function AutomationGroup({ name, count, startOpen, selected, unread, children }: {
  name: string; count: number; startOpen: boolean; selected?: string; unread: boolean; children: React.ReactNode
}) {
  const [open, setOpen] = React.useState(startOpen || Boolean(selected))
  React.useEffect(() => { if (selected) setOpen(true) }, [selected])
  return <>
    <div className="sidebar-session">
      <button className="sidebar-session-link" aria-expanded={open} title={name} onClick={() => setOpen(!open)}>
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

function DayGroups({ rows, flat, unlabeled, matches, automationNames, ...rowProps }: Actions & {
  rows: Row[]; flat?: boolean; unlabeled?: boolean; matches?(row: Row): boolean; automationNames?: ReadonlyMap<string, string>
}) {
  const now = useMinuteClock() // A family moves between groups as its state changes, on the shared clock.
  const unseen = React.useContext(UnseenSessions)
  React.useSyncExternalStore(subscribeArchiveAfter, archiveAfterDays, archiveAfterDays) // Regroup when the window changes.
  React.useSyncExternalStore(subscribeArchivedSessions, archivedSessionsVersion, archivedSessionsVersion) // And when a family is filed by hand.
  // User expand/collapse choices outlive a family moving between the groups below.
  const openChoices = React.useRef(new Map<string, boolean>())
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
    // Filing it by hand is a decision about exactly that family, so it goes even while open.
    else if (family.length && family.every(member => autoArchived(member.session, member.sent, now))
      && (archiveChoice(row.session) || !family.some(member => member.session.id === rowProps.selected || unseen.has(member.session.id)))) archived.push(row)
    else rest.push(row)
  }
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
  // Only a family in Recent or the Archive can be filed by hand. A session the server archived stays where it is.
  // Search results and project lists never archive, so their rows offer nothing to file.
  const fileable = new Map<string, boolean>(flat || unlabeled ? [] : [
    ...rest.map(row => [row.session.id, false] as [string, boolean]),
    ...archived.filter(row => row.session.status !== "archived").map(row => [row.session.id, true] as [string, boolean]),
  ])
  const family = (row: Row) => {
    const nested = descendants(row.session.id)
    return <React.Fragment key={row.session.id}>
      <SessionRow row={row} nested={nested} child={flat && Boolean(row.session.parentSessionId)} archived={fileable.get(row.session.id)} {...rowProps} />
      {nested.length > 0 && <ChildGroup parent={row} rows={nested} openChoices={openChoices}
        kind={nested.every(item => related.has(item.session.id)) ? "related" : "child"} {...rowProps} />}
    </React.Fragment>
  }
  // A run that leads someone's own session on the same pull request stays out, so that session is not tucked away with it.
  const automationOf = (row: Row) => flat || descendants(row.session.id).some(member => related.has(member.session.id) && !member.session.automationId)
    ? undefined : row.session.automationId
  /** Lists families in order, gathering an automation's repeated runs where its newest one sits. */
  const list = (items: Row[], startOpen = false) => {
    const runs = new Map<string, Row[]>()
    for (const row of items) {
      const id = automationOf(row)
      if (!id) continue
      if (!runs.has(id)) runs.set(id, [])
      runs.get(id)!.push(row)
    }
    return items.map(row => {
      const id = automationOf(row)
      const group = id ? runs.get(id)! : []
      if (!id || group.length < 2) return family(row)
      if (group[0] !== row) return null
      const members = group.flatMap(run => [run, ...descendants(run.session.id)]).map(member => member.session.id)
      return <AutomationGroup key={`automation:${id}`} name={automationName(id)} count={group.length} startOpen={startOpen}
        selected={members.find(member => member === rowProps.selected)} unread={members.some(member => unseen.has(member))}>
        {group.map(run => family({ ...run, title: run.title.replace(/^\[Auto\] /, "") }))}
      </AutomationGroup>
    })
  }
  if (unlabeled) return <>{list([...pinned, ...recent])}</>
  return <>{groups.map(([label, items]) => (
    // The Archive starts closed: long-inactive families are kept, not shown.
    <details className="session-day" data-group={label} key={label} open={label !== "Archive" || undefined}>
      <summary>{label}<small>{items.length}</small><ChevronDown size={12} aria-hidden /></summary>
      {/* Repeated runs only tuck away once they are history: what needs the user, is running or was pinned stays in view. */}
      {list(items, label !== "Recent" && label !== "Archive")}
    </details>
  ))}</>
}
