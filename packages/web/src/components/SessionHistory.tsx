import React from "react"
import { DropdownMenu } from "radix-ui"
import { ChevronDown, ChevronRight, Ellipsis, Folder, FolderInput, Link2, Pencil, Pin, PinOff, Slack, Trash2 } from "lucide-react"
import { canSyncToSlack, readableTitle, type Session, type SessionFolder } from "@moyai/shared"
import { sessionStatus } from "./SessionStatus"

const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" })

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
    const isSlack = slack.has(session.id)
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
  | { kind: "New folder" }
  | { kind: "Rename folder" | "Delete folder"; folder: SessionFolder }
  | { kind: "Rename session" | "Move to folder"; session: Session }
  | { kind: "Sync with Slack"; session: Session }

export function SlackSyncAction({ session, isSlack, onAction }: {
  session: Session; isSlack: boolean; onAction(action: OrganizationAction): void
}) {
  if (!canSyncToSlack(session)) return null
  return <DropdownMenu.Item onSelect={() => onAction({ kind: "Sync with Slack", session })}>
    <Slack size={15} />{isSlack ? "View Slack conversation" : "Sync with Slack"}
  </DropdownMenu.Item>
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

function SessionRow({ row: { session, title, preview, isSlack, day, clock }, child, selected, onOpen, onDelete, onTogglePin, onAction }: Actions & {
  row: Row; child?: boolean
}) {
  const showSlackSource = isSlack && !child
  const status = sessionStatus[session.status]
  const quiet = session.status === "paused" || session.status === "idle"
  const state = quiet ? <span className="sr-only">{status}</span> :
    <span className="session-state" data-status={session.status}>{status}</span>
  const linked = session.linkedFromSessionId && <Link2 size={11} aria-label="Linked session" />
  const timestamp = <time dateTime={session.lastUserMessage?.at ?? session.createdAt}
    aria-label={`${session.lastUserMessage ? "Last message" : "Created"} ${day}, ${clock}`}>{clock}</time>
  return <div className="sidebar-session">
    <button className="sidebar-session-link" onClick={() => onOpen(session.id)}
      aria-current={selected === session.id ? "page" : undefined}
      title={[session.title, preview, status, day, clock].filter(Boolean).join(" · ")}>
      <span className="sidebar-session-heading">
        <span className="session-title">{title}</span>
        {linked}{timestamp}
      </span>
      {showSlackSource
        ? <span className="session-byline"><Slack size={11} aria-hidden />Slack{state}</span>
        : quiet ? state : <span className="session-byline">{state}</span>}
    </button>
    <button className="sidebar-session-pin" aria-label={`${session.pinned ? "Unpin" : "Pin"} session: ${session.title}`}
      aria-pressed={session.pinned ?? false} onClick={() => onTogglePin(session)}>
      {session.pinned ? <PinOff size={14} /> : <Pin size={14} />}
    </button>
    <ActionsMenu name={title}>
      <DropdownMenu.Item onSelect={() => onAction({ kind: "Rename session", session })}><Pencil size={15} />Rename session</DropdownMenu.Item>
      <DropdownMenu.Item onSelect={() => onAction({ kind: "Move to folder", session })}><FolderInput size={15} />Move to folder</DropdownMenu.Item>
      <SlackSyncAction session={session} isSlack={isSlack} onAction={onAction} />
      <DropdownMenu.Item onSelect={() => onDelete(session)}><Trash2 size={15} />Delete session</DropdownMenu.Item>
    </ActionsMenu>
  </div>
}

function FolderGroup({ folder, rows, ...actions }: Actions & { folder: SessionFolder; rows: Row[] }) {
  const active = rows.some(row => row.session.id === actions.selected)
  const [open, setOpen] = React.useState(active)
  React.useEffect(() => { if (active) setOpen(true) }, [active, actions.selected])
  return <>
    <div className="sidebar-session">
      <button className="sidebar-link folder-link" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}<Folder size={15} />
        <span title={folder.name}>{folder.name}</span><small>{rows.length}</small>
      </button>
      <ActionsMenu name={folder.name}>
        <DropdownMenu.Item onSelect={() => actions.onAction({ kind: "Rename folder", folder })}><Pencil size={15} />Rename folder</DropdownMenu.Item>
        <DropdownMenu.Item onSelect={() => actions.onAction({ kind: "Delete folder", folder })}><Trash2 size={15} />Delete folder</DropdownMenu.Item>
      </ActionsMenu>
    </div>
    {open && <div className="folder-history">
      {rows.length ? <DayGroups rows={rows} {...actions} /> : <p>Choose “Move to folder” on a session to add it here.</p>}
    </div>}
  </>
}

export function SessionHistory({ rows, folders = [], flat, ...actions }: Actions & {
  rows: Row[]; flat?: boolean; folders?: SessionFolder[]
}) {
  if (flat || !folders.length) return <DayGroups rows={rows} flat={flat} {...actions} />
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
  const pinned: Row[] = []
  const groups = new Map(folders.map(folder => [folder.id, [] as Row[]]))
  const recent: Row[] = []
  for (const row of rows) {
    if (isPinnedBranch(row)) {
      pinned.push(row)
      continue
    }
    const group = row.session.folderId && groups.get(row.session.folderId)
    if (group) group.push(row)
    else recent.push(row)
  }
  return <>
    {pinned.length > 0 && <DayGroups rows={pinned} {...actions} />}
    {folders.map(folder => <FolderGroup key={folder.id} folder={folder} rows={groups.get(folder.id)!} {...actions} />)}
    <DayGroups rows={recent} {...actions} />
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

function DayGroups({ rows, flat, ...rowProps }: Actions & { rows: Row[]; flat?: boolean }) {
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  const labels = new Map([[date.format(today), "Today"], [date.format(yesterday), "Yesterday"]])
  // Group child sessions under their parent; a child whose parent is not listed stays top-level.
  // Search results stay flat so the displayed order matches the ranked order Enter opens.
  const listed = new Set(rows.map(row => row.session.id))
  const children = new Map<string, Row[]>()
  const days = new Map<string, Row[]>()
  // Pinned sessions surface in their own group, above the day groups and outside child nesting.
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
    if (!days.has(row.day)) days.set(row.day, [])
    days.get(row.day)!.push(row)
  }
  // Grandchildren flatten into the nearest top-level ancestor's group, one indent deep.
  const descendants = (id: string, seen: Set<string>): Row[] => {
    if (seen.has(id)) return []
    seen.add(id)
    return (children.get(id) ?? []).flatMap(row => [row, ...descendants(row.session.id, seen)])
  }
  const groups: [string, Row[]][] = [
    ...(pinned.length ? [["Pinned", pinned] as [string, Row[]]] : []),
    ...Array.from(days, ([day, items]) => [labels.get(day) ?? day, items] as [string, Row[]]),
  ]
  return <>{groups.map(([label, items]) => (
    <details className="session-day" key={label} open>
      <summary>{label}<ChevronDown size={12} aria-hidden /></summary>
      {items.map(row => {
        const nested = descendants(row.session.id, new Set())
        return <React.Fragment key={row.session.id}>
          <SessionRow row={row} child={flat && Boolean(row.session.parentSessionId)} {...rowProps} />
          {nested.length > 0 && <ChildGroup parent={row} rows={nested} {...rowProps} />}
        </React.Fragment>
      })}
    </details>
  ))}</>
}
