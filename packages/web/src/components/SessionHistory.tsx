import React from "react"
import { DropdownMenu } from "radix-ui"
import { Check, ChevronDown, ChevronRight, Ellipsis, Folder, FolderInput, GitMerge, GitPullRequest, GitPullRequestClosed, Link, Link2, LoaderCircle, Pencil, Pin, PinOff, Slack, Trash2 } from "lucide-react"
import { canSyncToSlack, readableTitle, type Session, type SessionCheckIn, type SessionFolder } from "@moyai/shared"
import { UnopenedSessions, UnseenSessions } from "../desktop"
import { sessionPath } from "../sessionRoute"
import { sessionStatus } from "./SessionStatus"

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

/** One shared minute tick so relative times and the Finished window stay current without new data. */
const clockListeners = new Set<() => void>()
let clockTimer: ReturnType<typeof setInterval> | undefined
let clockNow = Date.now()
function subscribeClock(listener: () => void) {
  clockListeners.add(listener)
  clockTimer ??= setInterval(() => { clockNow = Date.now(); clockListeners.forEach(notify => notify()) }, 60_000)
  return () => {
    clockListeners.delete(listener)
    if (!clockListeners.size && clockTimer) { clearInterval(clockTimer); clockTimer = undefined }
  }
}
/** Re-renders each minute. Grouping uses it too, since a result ages out of Active without any new data. */
export function useMinuteClock() {
  return React.useSyncExternalStore(subscribeClock, () => clockNow, () => clockNow)
}

/** A session that went quiet within this window still reads as freshly finished. */
const FINISHED_WINDOW_MS = 6 * 3600_000

export type RowTone = "working" | "waiting" | "attention" | "failed" | "finished" | "quiet"

/** "Checks back in 4 minutes": a quiet session that will resume by itself is not finished. */
export function checkInLabel({ at, waitingOn }: SessionCheckIn, now = Date.now()) {
  if (!at) return waitingOn === "ci" ? "Waiting on CI" : "Waiting on review"
  const due = new Date(at)
  const minutes = Math.round((due.getTime() - now) / 60_000)
  if (minutes < 1) return "Checking back"
  if (minutes < 60) return `Checks back ${relative.format(minutes, "minute")}`
  return `Checks back ${due.toDateString() === new Date(now).toDateString() ? time.format(due) : shortDay.format(due)}`
}

/** One word and a color per row so in-progress, blocked and finished work stand apart at a glance. */
export function rowState(session: Session, sent: Date, now = Date.now()): { tone: RowTone; label: string } {
  switch (session.status) {
    case "allocating": case "running": case "checkpointing": return { tone: "working", label: "Working" }
    case "waiting_approval": return { tone: "attention", label: "Needs approval" }
    case "failed": return { tone: "failed", label: "Failed" }
    case "archived": return { tone: "quiet", label: "Archived" }
  }
  const goal = session.goal?.state
  if (goal === "blocked") return { tone: "attention", label: goalStateLabel.blocked }
  if (goal === "active" || goal === "verifying") return { tone: "working", label: goalStateLabel[goal] }
  if (goal === "paused") return { tone: "quiet", label: "Goal paused" }
  if (session.checkIn) return { tone: "waiting", label: checkInLabel(session.checkIn, now) }
  const lastActive = Date.parse(session.lastActiveAt)
  // No recorded events means it never ran. A harness-switch fork records a status event on creation,
  // so it only counts once someone has prompted it.
  const ran = session.latestEventSeq > 0 && !(session.linkedFromSessionId && !session.lastUserMessage)
  if (session.status === "idle" && ran && now - lastActive < FINISHED_WINDOW_MS) return { tone: "finished", label: "Finished" }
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

/** What needs someone comes first in Active, then what stopped unopened, then what is still going. */
const ACTIVE_ORDER: RowTone[] = ["attention", "failed", "finished", "working", "waiting"]
const SETTLED = ACTIVE_ORDER.length

/**
 * Where a session sits in Active, or SETTLED when it belongs in Recent. Work that stopped stays only for
 * its owner and only until they open it, so nobody misses a result.
 */
function activeRank({ session, sent }: Row, unopened: ReadonlySet<string>, now = Date.now()) {
  const { tone } = rowState(session, sent, now)
  if (tone === "attention" || tone === "working") return ACTIVE_ORDER.indexOf(tone)
  // A repeating schedule is not a task in progress, whether or not its last run has been opened.
  if (tone === "waiting") return session.checkIn?.recurring ? SETTLED : ACTIVE_ORDER.indexOf(tone)
  // The unopened set already holds only sessions that stopped, including one whose sandbox has since paused.
  const stopped = unopened.has(session.id) && !session.sharedBy && now - Date.parse(session.lastActiveAt) < FINISHED_WINDOW_MS
  return stopped ? ACTIVE_ORDER.indexOf(tone === "failed" ? "failed" : "finished") : SETTLED
}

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
  onAction(action: OrganizationAction): void
}

function ActionsMenu({ name, children }: { name: string; children: React.ReactNode }) {
  return <DropdownMenu.Root>
    <DropdownMenu.Trigger className="session-actions" aria-label={`Actions for ${name}`}><Ellipsis size={16} /></DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content className="menu" align="end" sideOffset={4} collisionPadding={8}>
        {children}
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
}

const unseenDot = <span className="session-unseen" role="img" aria-label="Unread update" />

export function UnseenDot({ id }: { id: string }) {
  return React.useContext(UnseenSessions).has(id) ? unseenDot : null
}

// Mirrors GitHub: an open PR wins, then merged, then closed.
const prStates = {
  open: { Icon: GitPullRequest, label: "open" },
  merged: { Icon: GitMerge, label: "merged" },
  closed: { Icon: GitPullRequestClosed, label: "closed" },
} as const

function pullRequestState(pullRequests: Session["pullRequests"]) {
  if (!pullRequests?.length) return undefined
  if (pullRequests.some(pr => pr.status === "open")) return "open"
  return pullRequests.some(pr => pr.status === "merged") ? "merged" : "closed"
}

function SessionRow({ row: { session, title, preview, isSlack, sent, day, clock }, child, selected, onOpen, onDelete, onTogglePin, onAction }: Actions & {
  row: Row; child?: boolean
}) {
  const showSlackSource = isSlack && !child
  useMinuteClock() // Re-render each minute; rowState reads the current time itself.
  const { tone, label } = rowState(session, sent)
  const prs = session.pullRequests?.length ?? 0
  const prState = pullRequestState(session.pullRequests)
  const PrIcon = prState ? prStates[prState].Icon : GitPullRequest
  const linked = session.linkedFromSessionId && <Link2 size={11} aria-label="Linked session" />
  return <div className="sidebar-session" data-tone={tone}>
    <button className="sidebar-session-link" onClick={() => onOpen(session.id)}
      aria-current={selected === session.id ? "page" : undefined}
      title={[session.title, preview, sessionStatus[session.status], day, clock].filter(Boolean).join(" · ")}>
      <span className="sidebar-session-heading">
        {child && tone === "working" && <LoaderCircle className="session-spinner" size={13} aria-hidden />}
        <UnseenDot id={session.id} /><span className="session-title">{title}</span>{linked}
      </span>
      <span className="session-byline">
        <time className="session-state" data-tone={tone} dateTime={session.lastUserMessage?.at ?? session.createdAt}
          aria-label={`${label}. ${session.lastUserMessage ? "Last message" : "Created"} ${day}, ${clock}`}>{label}</time>
        {session.sharedBy && <span className="session-owner" title={`Started by ${session.sharedBy}`}>Started by {session.sharedBy}</span>}
        {prState && <span className="session-prs" data-state={prState}
          aria-label={`${prs} pull request${prs === 1 ? "" : "s"}, ${prStates[prState].label}`}>
          <PrIcon size={12} aria-hidden />{prs}</span>}
        {showSlackSource && <span className="session-source"><Slack size={12} aria-label="From Slack" /></span>}
      </span>
    </button>
    <button className="sidebar-session-pin" aria-label={`${session.pinned ? "Unpin" : "Pin"} session: ${session.title}`}
      aria-pressed={session.pinned ?? false} onClick={() => onTogglePin(session)}>
      {session.pinned ? <PinOff size={14} /> : <Pin size={14} />}
    </button>
    <ActionsMenu name={title}>
      <CopyLinkAction session={session} />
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

function FolderGroup({ folder, rows, ...actions }: Actions & { folder: SessionFolder; rows: Row[] }) {
  const unseen = React.useContext(UnseenSessions)
  const active = rows.some(row => row.session.id === actions.selected)
  const [open, setOpen] = React.useState(active)
  React.useEffect(() => { if (active) setOpen(true) }, [active, actions.selected])
  return <>
    <div className="sidebar-session">
      <button className="sidebar-link folder-link" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}<Folder size={15} />
        <span title={folder.name}>{folder.name}</span><small>{rows.length}</small>
        {!open && rows.some(row => unseen.has(row.session.id)) && unseenDot}
      </button>
      <ActionsMenu name={folder.name}>
        <DropdownMenu.Item onSelect={() => actions.onAction({ kind: "Rename project", folder })}><Pencil size={15} />Rename project</DropdownMenu.Item>
        <DropdownMenu.Item onSelect={() => actions.onAction({ kind: "Delete project", folder })}><Trash2 size={15} />Delete project</DropdownMenu.Item>
      </ActionsMenu>
    </div>
    {open && <div className="folder-history">
      {rows.length ? <DayGroups rows={rows} unlabeled {...actions} /> : <p>Choose “Move to project” on a session to add it here.</p>}
    </div>}
  </>
}

/** One group of rows as the sidebar draws it: pinned rows, then top-level rows split into Active and Recent. */
function layout(rows: Row[], unopened: ReadonlySet<string>, flat?: boolean) {
  // Group child sessions under their parent; a child whose parent is not listed stays top-level.
  // Search results stay flat so the displayed order matches the ranked order Enter opens.
  const listed = new Set(rows.map(row => row.session.id))
  const children = new Map<string, Row[]>()
  const top: Row[] = []
  // Pinned sessions surface in their own group, above the recent list and outside child nesting.
  const pinned: Row[] = []
  for (const row of rows) {
    if (!flat && row.session.pinned) {
      pinned.push(row)
      continue
    }
    const parentId = row.session.parentSessionId
    if (!flat && parentId && parentId !== row.session.id && listed.has(parentId)) {
      if (!children.has(parentId)) children.set(parentId, [])
      children.get(parentId)!.push(row)
      continue
    }
    top.push(row)
  }
  // Grandchildren flatten into the nearest top-level ancestor's group, one indent deep.
  const descendants = (id: string, seen = new Set<string>()): Row[] => {
    if (seen.has(id)) return []
    seen.add(id)
    return (children.get(id) ?? []).flatMap(row => [row, ...descendants(row.session.id, seen)])
  }
  // A family is active while the session that started it, or a child nested under it, is.
  const ranked = top.map(row => ({ row, rank: flat ? SETTLED
    : Math.min(...[row, ...descendants(row.session.id)].map(member => activeRank(member, unopened))) }))
  return {
    pinned, top, descendants,
    active: ranked.filter(item => item.rank < SETTLED).sort((a, b) => a.rank - b.rank).map(item => item.row),
    settled: ranked.filter(item => item.rank === SETTLED).map(item => item.row),
  }
}

/**
 * A folder is a session's home and always lists it. Pinned and Active are shortcuts above the folders:
 * they add a way to reach a filed session and never take it out of its folder.
 */
function byFolder(rows: Row[], folders: SessionFolder[], unopened: ReadonlySet<string>) {
  const byId = new Map(rows.map(row => [row.session.id, row]))
  const isPinnedBranch = (row: Row): boolean => {
    const seen = new Set<string>()
    let current: Row | undefined = row
    while (current && !seen.has(current.session.id)) {
      if (current.session.pinned) return true
      seen.add(current.session.id)
      current = current.session.parentSessionId ? byId.get(current.session.parentSessionId) : undefined
    }
    return false
  }
  const root = (row: Row): string => {
    const seen = new Set<string>()
    let current = row
    for (;;) {
      seen.add(current.session.id)
      const parent = current.session.parentSessionId ? byId.get(current.session.parentSessionId) : undefined
      if (!parent || seen.has(parent.session.id)) return current.session.id
      current = parent
    }
  }
  const activeRoots = new Set(rows.filter(row => !isPinnedBranch(row) && activeRank(row, unopened) < SETTLED).map(root))
  const leading: Row[] = []
  const groups = new Map(folders.map(folder => [folder.id, [] as Row[]]))
  const recent: Row[] = []
  for (const row of rows) {
    const leads = isPinnedBranch(row) || activeRoots.has(root(row))
    if (leads) leading.push(row)
    const group = row.session.folderId && groups.get(row.session.folderId)
    if (group) group.push(row)
    else if (!leads) recent.push(row)
  }
  return { leading, groups, recent }
}

/**
 * The sessions the sidebar filter narrows: every family under Active and Recent, named by the session that
 * started it. Pinned sessions and what is filed in a folder are left alone, since their owner put them there.
 */
export function filterableRows(rows: Row[], folders: SessionFolder[], unopened: ReadonlySet<string>): Row[] {
  const groups = folders.length ? (({ leading, recent }) => [leading, recent])(byFolder(rows, folders, unopened)) : [rows]
  return groups.flatMap(group => (({ active, settled }) => [...active, ...settled])(layout(group, unopened)))
}

export function SessionHistory({ rows, folders = [], flat, matches, ...actions }: Actions & {
  rows: Row[]; flat?: boolean; folders?: SessionFolder[]
  /** Narrows the Active and Recent groups to the families it accepts. Search results ignore it. */
  matches?(row: Row): boolean
}) {
  const unopened = React.useContext(UnopenedSessions)
  useMinuteClock()
  if (flat || !folders.length) return <DayGroups rows={rows} flat={flat} matches={flat ? undefined : matches} {...actions} />
  const { leading, groups, recent } = byFolder(rows, folders, unopened)
  return <>
    {leading.length > 0 && <DayGroups rows={leading} matches={matches} {...actions} />}
    {folders.map(folder => <FolderGroup key={folder.id} folder={folder} rows={groups.get(folder.id)!} {...actions} />)}
    <DayGroups rows={recent} matches={matches} {...actions} />
  </>
}

/** Small families stay expanded; larger ones start collapsed unless the open session is inside. */
const AUTO_OPEN_CHILDREN = 3
/** Long child lists render in pages so hundreds of children don't flood the sidebar. */
const CHILD_PAGE = 20

function ChildGroup({ parent, rows, ...rowProps }: Actions & { parent: Row; rows: Row[] }) {
  const active = rows.some(row => row.session.id === rowProps.selected)
  const [open, setOpen] = React.useState(active || rows.length <= AUTO_OPEN_CHILDREN)
  const [limit, setLimit] = React.useState(CHILD_PAGE)
  React.useEffect(() => { if (active) setOpen(true) }, [active, rowProps.selected])
  const activeIndex = rows.findIndex(row => row.session.id === rowProps.selected)
  const shown = rows.slice(0, Math.max(limit, activeIndex + 1))
  const label = `${rows.length} child session${rows.length === 1 ? "" : "s"}`
  return <div className="session-children" role="group" aria-label={`Child sessions of ${parent.session.title}`}>
    <button className="session-children-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}{label}
    </button>
    {open && shown.map(childRow => <SessionRow key={childRow.session.id} row={childRow} child {...rowProps} />)}
    {open && shown.length < rows.length &&
      <button className="session-children-toggle" onClick={() => setLimit(shown.length + CHILD_PAGE)}>
        Show {Math.min(CHILD_PAGE, rows.length - shown.length)} more of {rows.length - shown.length}
      </button>}
  </div>
}

function DayGroups({ rows, flat, unlabeled, matches, ...rowProps }: Actions & {
  rows: Row[]; flat?: boolean; unlabeled?: boolean; matches?(row: Row): boolean
}) {
  const { pinned, top, active, settled, descendants } = layout(rows, React.useContext(UnopenedSessions), flat)
  // A family is judged by the session that started it, so a child follows its parent in or out.
  const kept = (items: Row[]) => matches ? items.filter(matches) : items
  const groups = ([["Pinned", pinned], ["Active", kept(active)], ["Recent", kept(settled)]] as [string, Row[]][])
    .filter(([, items]) => items.length)
  const list = (items: Row[]) => items.map(row => {
    const nested = descendants(row.session.id)
    return <React.Fragment key={row.session.id}>
      <SessionRow row={row} child={flat && Boolean(row.session.parentSessionId)} {...rowProps} />
      {nested.length > 0 && <ChildGroup parent={row} rows={nested} {...rowProps} />}
    </React.Fragment>
  })
  if (unlabeled) return <>{list([...pinned, ...top])}</>
  return <>{groups.map(([label, items]) => (
    <details className="session-day" key={label} open>
      <summary>{label}<small>{items.length}</small><ChevronDown size={12} aria-hidden /></summary>
      {list(items)}
    </details>
  ))}</>
}
