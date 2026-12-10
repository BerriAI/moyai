import { useEffect, useId, useRef, useState } from "react"
import { ArrowLeft, ListTodo, Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import {
  createBotTask, deleteBotTask, getBotTask, getBotTaskBoardPolicy, listBotTaskBoards, listBotTasks, releaseBotTask, setBotTaskBoard, updateBotTask,
  type BotTaskBoardView, type BotTaskCreate, type BotTaskView, type ListBotTasksData,
} from "../generated/api"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"
import { BotPromises } from "./bot-promises"

const statuses = {
  up_next: "Up next", working: "Working", in_review: "In review", complete: "Complete", canceled: "Canceled",
} satisfies Record<BotTaskView["status"], string>
const priorities = { urgent: "Urgent", high: "High", normal: "Normal", low: "Low" } satisfies Record<BotTaskView["priority"], string>
type TaskQuery = NonNullable<ListBotTasksData["query"]>
const taskDraft = (task?: BotTaskView): BotTaskCreate => ({
  request_key: crypto.randomUUID(), title: task?.title ?? "", description: task?.description ?? "",
  status: task?.status ?? "up_next", priority: task?.priority ?? "normal", folder: task?.folder ?? "",
  tags: task?.tags ?? [], depends_on: task?.depends_on ?? [],
})

export function BotTaskBoardsPage() {
  const read = useBotRead("task-boards", async signal => (await listBotTaskBoards({ signal })).data)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { document.title = "Task boards · Moyai"; heading.current?.focus() }, [])
  return <section className="bots-inventory">
    <header className="bots-heading"><div><h1 ref={heading} tabIndex={-1}>Task boards</h1>
      <p>Track each bot’s work, assignees and sessions.</p></div>
      <Button variant="outline" asChild><a href="#bots"><ArrowLeft />All bots</a></Button></header>
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      {read.data.items.length ? <ul className="bot-work-list" aria-label="Bot task boards">{read.data.items.map(board =>
        <li key={board.bot_id}><a className="bot-member-row bot-history-row" href={`#bots/${board.bot_id}/tasks`}>
          <ListTodo aria-hidden="true" /><div><strong>{board.name}</strong>
            <p>{board.visibility === "organization" ? "Organization members can read and edit tasks" : "Private · people who can use this bot"}</p></div>
        </a></li>,
      )}</ul> : <div className="bot-empty"><h2>No task boards available</h2><p>Create a bot or ask for access to an existing board.</p></div>}
    </>}
  </section>
}

export function BotTaskBoardPage({ botId, route }: { botId: string; route: string }) {
  const params = new URLSearchParams(route.split("?")[1])
  const filterStatus = (Object.keys(statuses) as Array<BotTaskView["status"]>).find(key => key === params.get("status"))
  const after = Math.max(0, Number.parseInt(params.get("after") ?? "0", 10) || 0)
  const search = (params.get("search") ?? "").slice(0, 200), folder = (params.get("folder") ?? "").slice(0, 100)
  const assignedTo = (params.get("assigned_to") ?? "").slice(0, 512) || undefined
  const unassigned = !assignedTo && params.get("unassigned") === "true"
  const [searchDraft, setSearchDraft] = useState(search), [folderDraft, setFolderDraft] = useState(folder)
  const [selected, setSelected] = useState<string | null>(null), [creating, setCreating] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const read = useBotRead(JSON.stringify([botId, filterStatus, after, search, folder, assignedTo, unassigned]), async signal =>
    (await listBotTasks({ path: { bot_id: botId }, query: {
      after, status: filterStatus, search, folder: folder || undefined,
      assigned_to: assignedTo, unassigned: unassigned || undefined,
    }, signal })).data)
  useEffect(() => { setSearchDraft(search); setFolderDraft(folder) }, [search, folder])
  useEffect(() => { document.title = `${read.data?.board.name ?? "Bot"} tasks · Moyai`; heading.current?.focus() }, [botId, Boolean(read.data)])
  useEffect(() => { if (!read.data) { setSelected(null); setCreating(false) } }, [Boolean(read.data)])
  function destination(changes: Partial<TaskQuery>) {
    const next = new URLSearchParams()
    const values = { after, status: filterStatus, search, folder, assigned_to: assignedTo, unassigned, ...changes }
    for (const key of ["after", "status", "search", "folder", "assigned_to", "unassigned"] as const) if (values[key]) next.set(key, String(values[key]))
    return `#bots/${botId}/tasks${next.size ? `?${next}` : ""}`
  }
  const choose = (changes: Partial<TaskQuery>) => { location.hash = destination({ after: 0, ...changes }) }
  const board = read.data?.board
  const assignees = new Map(read.data?.items.flatMap(task => task.assignee ? [[task.assignee.user_id, task.assignee.name] as const] : []))
  if (assignedTo && assignedTo !== "me" && !assignees.has(assignedTo)) assignees.set(assignedTo, "Selected person")
  return <section className="bots-inventory">
    <header className="bots-heading"><div><h1 ref={heading} tabIndex={-1}>{board?.name ?? "Bot"} tasks</h1>
      <p>Keep a durable record of work across chats and coordinator restarts.</p></div>
      <div className="bot-actions"><Button variant="outline" asChild><a href="#bots/tasks"><ArrowLeft />Task boards</a></Button>
        {board?.can_open_bot && <Button variant="outline" asChild><a href={`#bots/${botId}/chat`}>Open bot</a></Button>}
        {board?.can_edit && <Button onClick={() => setCreating(true)}><Plus />New task</Button>}</div></header>
    {!read.data || !board ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      <p className="bot-hint">{board.visibility === "organization" ? "Organization members can read and edit this board."
        : "Only people who can use this bot can read and edit this board."} Task content does not grant permission to run work.</p>
      {board.can_share && <BoardSharing board={board} changed={read.refresh} accessLost={read.clear} />}
      <form className="bots-toolbar" onSubmit={event => { event.preventDefault(); choose({ search: searchDraft.trim(), folder: folderDraft.trim() }) }}>
        <Input type="search" aria-label="Search task titles" placeholder="Search task titles" maxLength={200} value={searchDraft} onChange={event => setSearchDraft(event.target.value)} />
        <Input aria-label="Filter by folder" placeholder="All folders" maxLength={100} value={folderDraft} onChange={event => setFolderDraft(event.target.value)} />
        <Select value={unassigned ? "unassigned" : assignedTo === "me" ? "me" : assignedTo ? `user:${assignedTo}` : "all"}
          onValueChange={value => choose({
            assigned_to: value === "me" ? "me" : value.startsWith("user:") ? value.slice(5) : undefined,
            unassigned: value === "unassigned",
          })}>
          <SelectTrigger aria-label="Filter by assignee"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All assignees</SelectItem>
            <SelectItem value="me">Assigned to me</SelectItem>
            <SelectItem value="unassigned">Unassigned</SelectItem>
            {assignees.size > 0 && <SelectGroup><SelectLabel>People on this page</SelectLabel>
              {[...assignees].map(([userId, name]) => <SelectItem key={userId} value={`user:${userId}`}>{name}</SelectItem>)}
            </SelectGroup>}
          </SelectContent>
        </Select>
        <Button type="submit" variant="outline">Filter</Button>
      </form>
      <div className="bot-work-filters" role="group" aria-label="Task status">
        <Button variant={!filterStatus ? "secondary" : "ghost"} aria-pressed={!filterStatus} onClick={() => choose({ status: undefined })}>All</Button>
        {(Object.keys(statuses) as Array<BotTaskView["status"]>).map(value =>
          <Button key={value} variant={filterStatus === value ? "secondary" : "ghost"} aria-pressed={filterStatus === value}
            onClick={() => choose({ status: value })}>{statuses[value]}</Button>)}
        <Button variant="outline" onClick={read.refresh}>Refresh</Button>
      </div>
      {read.data.items.length ? <ul className="bot-work-list" aria-label="Tasks">{read.data.items.map(task =>
        <li key={task.id}><div className="bot-member-row">
          <div><Button variant="link" className="bot-task-title" onClick={() => setSelected(task.id)}>{task.key} · {task.title}</Button>
            <p>{priorities[task.priority]} priority{task.folder && ` · ${task.folder}`}{task.claimed && " · Session assigned"}
              {` · ${task.assignee ? `Assignee: ${task.assignee.name}` : "Unassigned"}`}
              {task.blocked_by.length > 0 && ` · ${task.blocked_by.length} blocking dependencies`}</p></div>
          <span>{statuses[task.status]}</span>
        </div></li>,
      )}</ul> : <div className="bot-empty"><h2>No matching tasks</h2><p>Add a task or clear your filters.</p>
        {(filterStatus || search || folder || assignedTo || unassigned || after > 0) && <Button variant="outline" onClick={() => choose({
          search: "", folder: "", status: undefined, assigned_to: undefined, unassigned: false,
        })}>Clear filters</Button>}</div>}
      <div className="bot-actions">
        {after > 0 && <Button variant="outline" asChild><a href={destination({ after: 0 })}>First tasks</a></Button>}
        {read.data.next_after !== null && <Button variant="outline" asChild><a href={destination({ after: read.data.next_after })}>Next tasks</a></Button>}
      </div>
      <BotPromises key={botId} botId={botId} accessLost={read.clear} />
      <Dialog open={creating} onOpenChange={setCreating}><DialogContent className="native-settings-dialog">
        <DialogHeader><DialogTitle>New task</DialogTitle><DialogDescription>Save work to this board. Creating a task does not start a session.</DialogDescription></DialogHeader>
        {creating && <TaskForm botId={botId} assigneeLookup={board.assignee_lookup} close={() => setCreating(false)} changed={read.refresh} accessLost={read.clear} />}
      </DialogContent></Dialog>
      <Dialog open={selected !== null} onOpenChange={open => { if (!open) setSelected(null) }}><DialogContent className="native-settings-dialog">
        <DialogHeader><DialogTitle>Task details</DialogTitle><DialogDescription>Review the current notes, status and assignment.</DialogDescription></DialogHeader>
        {selected && <TaskDetail key={selected} botId={botId} taskId={selected} assigneeLookup={board.assignee_lookup} close={() => setSelected(null)} changed={read.refresh} accessLost={read.clear} />}
      </DialogContent></Dialog>
    </>}
  </section>
}

export function BotTaskSharing({ botId, changed, accessLost }: { botId: string; changed: () => void; accessLost: () => void }) {
  const read = useBotRead(`${botId}:board-policy`, async signal => (await getBotTaskBoardPolicy({ path: { bot_id: botId }, signal })).data)
  return <div className="bot-sharing-note"><h2>Task board</h2>
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      <p>{read.data.visibility === "organization" ? "Organization members can read and edit task content." : "The board is private to people who can use this bot."}</p>
      <BoardSharing board={read.data} changed={() => { read.refresh(); changed() }} accessLost={() => { read.clear(); accessLost() }} />
    </>}
  </div>
}

function BoardSharing({ board, changed, accessLost }: { board: BotTaskBoardView; changed: () => void; accessLost: () => void }) {
  const [open, setOpen] = useState(false), [ack, setAck] = useState(false)
  const write = useBotWrite(accessLost)
  const publicBoard = board.visibility === "organization"
  return <><Button variant="outline" onClick={() => { setAck(false); setOpen(true) }}>Board sharing</Button>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent className="native-settings-dialog">
      <DialogHeader><DialogTitle>Board sharing</DialogTitle><DialogDescription>
        {publicBoard ? "Make this board private to people who can use the bot."
          : "Share existing and future tasks and promises with your organization. Members can edit task titles, notes, tags and updates, and read promise outcomes and delivery notes."}
      </DialogDescription></DialogHeader>
      {!publicBoard && <label className="bot-check"><Checkbox checked={ack} onCheckedChange={value => setAck(value === true)} />
        I understand that all organization members can read this board and its promises, and edit its tasks.</label>}
      {!board.organization_available && !publicBoard && <p>Organization sharing requires a connected organization.</p>}
      <p>This setting does not share the bot’s conversations or connected accounts.</p>
      {write.error && <p role="alert">{write.error}</p>}
      <div className="ns-dialog-actions"><Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
        <Button disabled={write.busy || (!publicBoard && (!ack || !board.organization_available))} onClick={() => {
          void write.run(() => setBotTaskBoard({ path: { bot_id: board.bot_id }, body: {
            revision: board.revision, visibility: publicBoard ? "private" : "organization", acknowledge_shared_content: ack,
          } }), () => { setOpen(false); changed() })
        }}>{write.busy ? "Saving…" : publicBoard ? "Make private" : "Share with organization"}</Button></div>
    </DialogContent></Dialog></>
}

function TaskDetail({ botId, taskId, assigneeLookup, close, changed, accessLost }: {
  botId: string; taskId: string; assigneeLookup: BotTaskBoardView["assignee_lookup"]; close: () => void; changed: () => void; accessLost: () => void
}) {
  const read = useBotRead(`${botId}:${taskId}`, async signal => (await getBotTask({ path: { bot_id: botId, task_id: taskId }, signal })).data)
  if (!read.data) return <ReadState error={read.error} retry={read.refresh} />
  return <><ReadNotice error={read.error} retry={read.refresh} />
    <TaskForm botId={botId} task={read.data} assigneeLookup={assigneeLookup} close={close} changed={changed} accessLost={() => { read.clear(); accessLost() }} />
  </>
}

function TaskDependencies({ botId, taskId, selected, onChange }: {
  botId: string; taskId?: string; selected: string[]; onChange: (value: string[]) => void
}) {
  const [search, setSearch] = useState("")
  const candidates = useBotRead(`${botId}:dependencies:${search}`, async signal =>
    (await listBotTasks({ path: { bot_id: botId }, query: { search, limit: 50 }, signal })).data)
  const current = useBotRead(JSON.stringify([botId, selected]), async signal => {
    const results = await Promise.allSettled(selected.map(task_id => getBotTask({ path: { bot_id: botId, task_id }, signal })))
    return results.flatMap(result => result.status === "fulfilled" ? [result.value.data] : [])
  })
  return <fieldset className="bot-form-fields"><legend>Dependencies</legend>
    <p className="bot-hint">These tasks must be complete before a session can start work on this task.</p>
    {selected.length > 0 && <ul className="bot-work-list" aria-label="Selected dependencies">{selected.map(value => {
      const item = current.data?.find(candidate => candidate.id === value)
      return <li key={value} className="bot-member-row"><div>{item ? `${item.key} · ${item.title}` : current.data ? "Unavailable task" : "Loading task…"}</div>
        <Button type="button" variant="ghost" aria-label={`Remove dependency ${item?.key ?? "task"}`} onClick={() => onChange(selected.filter(id => id !== value))}>Remove</Button></li>
    })}</ul>}
    <Input type="search" aria-label="Find a dependency by title" placeholder="Find a task by title" maxLength={200} value={search} onChange={event => setSearch(event.target.value)} />
    {!candidates.data ? <ReadState error={candidates.error} retry={candidates.refresh} /> : <>
      <ReadNotice error={candidates.error} retry={candidates.refresh} />
      <Select value="" onValueChange={value => { if (!selected.includes(value)) onChange([...selected, value]) }}>
        <SelectTrigger aria-label="Add dependency" disabled={selected.length >= 100}><SelectValue placeholder="Choose a task" /></SelectTrigger>
        <SelectContent>{candidates.data.items.filter(item => item.id !== taskId && !selected.includes(item.id)).map(item =>
          <SelectItem key={item.id} value={item.id}>{item.key} · {item.title}</SelectItem>)}</SelectContent>
      </Select>
      {candidates.data.next_after !== null && <p className="bot-hint">Showing the first 50 matches. Search for a more specific title.</p>}
    </>}
  </fieldset>
}

function TaskForm({ botId, task, assigneeLookup, close, changed, accessLost }: {
  botId: string; task?: BotTaskView; assigneeLookup: BotTaskBoardView["assignee_lookup"]; close: () => void; changed: () => void; accessLost: () => void
}) {
  const id = useId(), write = useBotWrite(accessLost)
  const [baseVersion, setBaseVersion] = useState(task?.version)
  const [draft, setDraft] = useState<BotTaskCreate>(() => taskDraft(task))
  const [tags, setTags] = useState((task?.tags ?? []).join(", ")), [dependencies, setDependencies] = useState(task?.depends_on ?? [])
  const [assigneeMode, setAssigneeMode] = useState<"keep" | "assign" | "unassign">("keep")
  const [assigneeName, setAssigneeName] = useState("")
  const [remove, setRemove] = useState(false)
  const [assigneeLabel, assigneeExample] = ({
    email: ["Assignee sign-in email", "person@example.com"],
    gateway_user_id: ["Assignee LiteLLM Gateway user ID", "Exact user ID"],
    username: ["Assignee sign-in name", "Exact sign-in name"],
  } as const)[assigneeLookup]
  const stale = task && baseVersion !== task.version
  const path = { bot_id: botId, task_id: task?.id ?? "" }
  const reset = () => {
    if (!task) return
    setBaseVersion(task.version)
    setDraft(taskDraft(task))
    setTags(task.tags.join(", ")); setDependencies(task.depends_on)
    setAssigneeMode("keep"); setAssigneeName("")
  }
  const done = () => { changed(); close() }
  return <form className="bot-form-fields" onSubmit={event => {
    event.preventDefault()
    const body: BotTaskCreate = { ...draft, tags: tags.split(",").map(value => value.trim()).filter(Boolean),
      depends_on: dependencies,
      ...(assigneeMode === "assign" ? { assignee: { username: assigneeName.trim() } }
        : assigneeMode === "unassign" ? { assignee: null } : {}),
    }
    void write.run(() => task && baseVersion !== undefined
      ? updateBotTask({ path, body: { ...body, version: baseVersion } })
      : createBotTask({ path: { bot_id: botId }, body }), done)
  }}>
    {stale && <p role="alert">This task changed while you were editing. Your draft is preserved.
      <Button type="button" variant="outline" onClick={reset}>Load current version</Button></p>}
    <label htmlFor={`${id}-title`}>Title<Input id={`${id}-title`} required maxLength={200} value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
    <label htmlFor={`${id}-notes`}>Notes<Textarea id={`${id}-notes`} maxLength={32000} value={draft.description} onChange={event => setDraft({ ...draft, description: event.target.value })} /></label>
    <div className="bot-actions">
      <Select value={draft.status} onValueChange={value => {
        const status = (Object.keys(statuses) as Array<BotTaskView["status"]>).find(key => key === value)
        if (status) setDraft({ ...draft, status })
      }}><SelectTrigger aria-label="Task status"><SelectValue /></SelectTrigger>
        <SelectContent>{Object.entries(statuses).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent></Select>
      <Select value={draft.priority} onValueChange={value => {
        const priority = (Object.keys(priorities) as Array<BotTaskView["priority"]>).find(key => key === value)
        if (priority) setDraft({ ...draft, priority })
      }}><SelectTrigger aria-label="Task priority"><SelectValue /></SelectTrigger>
        <SelectContent>{Object.entries(priorities).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent></Select>
    </div>
    <fieldset className="bot-form-fields"><legend>Assignee</legend>
      <p>{assigneeMode === "unassign" ? "Unassigned when saved" : task?.assignee?.name ?? "Unassigned"}</p>
      {assigneeMode === "assign" && <label htmlFor={`${id}-assignee`}>
        {assigneeLabel}
        <Input id={`${id}-assignee`} required maxLength={254} value={assigneeName} placeholder={assigneeExample}
          autoComplete="off" aria-describedby={`${id}-assignee-help`} onChange={event => setAssigneeName(event.target.value)} />
      </label>}
      <p className="bot-hint" id={`${id}-assignee-help`}>Choose someone who has already signed in to Moyai.
        Assignment records responsibility. It does not share access, send a notification or change the linked session.</p>
      <div className="bot-actions">
        {assigneeMode !== "assign" && <Button type="button" variant="outline" onClick={() => setAssigneeMode("assign")}>
          {task?.assignee ? "Change assignee" : "Assign person"}</Button>}
        {task?.assignee && assigneeMode !== "unassign" && <Button type="button" variant="outline" onClick={() => setAssigneeMode("unassign")}>Unassign</Button>}
        {assigneeMode !== "keep" && <Button type="button" variant="ghost" onClick={() => { setAssigneeMode("keep"); setAssigneeName("") }}>
          {task?.assignee ? "Keep current assignee" : "Keep unassigned"}</Button>}
      </div>
    </fieldset>
    <label htmlFor={`${id}-folder`}>Folder<Input id={`${id}-folder`} maxLength={100} value={draft.folder} onChange={event => setDraft({ ...draft, folder: event.target.value })} /></label>
    <label htmlFor={`${id}-tags`}>Tags, separated by commas<Input id={`${id}-tags`} value={tags} onChange={event => setTags(event.target.value)} /></label>
    <TaskDependencies botId={botId} taskId={task?.id} selected={dependencies} onChange={setDependencies} />
    {task && <p className="bot-hint">{task.key} · Version {task.version}</p>}
    {task?.session_id && <Button type="button" variant="outline" asChild><a href={`#${task.session_id}`}>Open assigned session</a></Button>}
    {write.error && <p role="alert">{write.error}</p>}
    {remove && <p role="alert">Remove this ticket from the board? Its assigned session continues running and any owed promises remain owed.</p>}
    <div className="ns-dialog-actions">
      {task && <Button type="button" variant="outline" disabled={write.busy || stale} onClick={() => {
        if (!remove) { setRemove(true); return }
        void write.run(() => deleteBotTask({ path, body: { version: task.version, request_key: crypto.randomUUID() } }), done)
      }}>{remove ? "Confirm removal" : "Remove task"}</Button>}
      {task?.session_id && <Button type="button" variant="outline" disabled={write.busy || stale} onClick={() => {
        void write.run(() => releaseBotTask({ path, body: { version: task.version, request_key: crypto.randomUUID() } }), done)
      }}>Release session</Button>}
      <Button type="button" variant="outline" onClick={close}>Cancel</Button>
      <Button disabled={write.busy || stale || !draft.title.trim() || (assigneeMode === "assign" && !assigneeName.trim())}>{write.busy ? "Saving…" : task ? "Save task" : "Create task"}</Button>
    </div>
  </form>
}
