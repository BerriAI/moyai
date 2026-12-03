import { useState } from "react"
import { Button } from "@/components/ui/button"
import { listBotWork, type ListBotWorkData, type BotWorkItem, type BotSummary } from "../generated/api"
import { ReadNotice, ReadState, useBotRead } from "./bot-state"

type BotWorkFilter = NonNullable<NonNullable<ListBotWorkData["query"]>["view"]>

export const workFilters = [
  { value: "all", label: "All work" }, { value: "waiting", label: "Needs input" },
  { value: "active", label: "Active" }, { value: "inactive", label: "Inactive" },
] satisfies { value: BotWorkFilter; label: string }[]
export const workStatusLabels = {
  idle: "Idle", queued: "Queued", starting: "Starting", running: "Working", saving: "Saving",
  stopping: "Stopping", waiting: "Needs input", failed: "Failed", stopped: "Stopped",
} satisfies Record<BotWorkItem["status"], string>

export function BotWorkPage({ bot }: { bot: BotSummary }) {
  const [filter, setFilter] = useState<BotWorkFilter>("all")
  const [cursors, setCursors] = useState<string[]>([])
  const before = cursors.at(-1)
  const read = useBotRead(`${bot.id}:work:${filter}:${before || ""}`, async signal =>
    (await listBotWork({ path: { bot_id: bot.id }, query: { view: filter, before, limit: 50 }, signal })).data)
  const choose = (value: BotWorkFilter) => { setFilter(value); setCursors([]) }
  return <div>
    <div className="bot-section-heading"><div><h2>Sessions</h2>
      <p>The current web chat and the sessions this bot starts, newest first. Open a session to see its work or respond using its available controls.</p>
      <p>Slack work stays in its original thread.</p>
    </div><Button variant="outline" onClick={read.refresh}>Refresh work</Button></div>
    <div className="bot-work-filters" role="group" aria-label="Filter bot work">
      {workFilters.map(item => <Button key={item.value} variant={filter === item.value ? "secondary" : "ghost"}
        aria-pressed={filter === item.value} onClick={() => choose(item.value)}>{item.label}</Button>)}
    </div>
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      {read.data.items.length ? <ul className="bot-work-list" aria-label="Bot work">{read.data.items.map(item =>
        <li key={item.session_id}><a className="bot-member-row bot-history-row" href={`#${item.session_id}`}>
          <div><strong>{item.title}</strong><p>{item.role === "coordinator" ? "Bot chat" : "Managed session"} · Updated <time dateTime={item.updated_at}>{new Date(item.updated_at).toLocaleString()}</time></p>
            {item.pending_questions > 0 && <p>{item.pending_questions} {item.pending_questions === 1 ? "question" : "questions"} to review</p>}</div>
          <span className="bot-work-status" data-status={item.status}>{workStatusLabels[item.status]}</span>
        </a></li>,
      )}</ul> : <div className="bot-empty">
        <h2>{filter === "waiting" ? "No sessions need input" : filter === "active" ? "No active work" : filter === "inactive" ? "No inactive sessions" : "No sessions yet"}</h2>
        <p>{filter === "all" ? "Start in the bot’s chat. Its managed sessions will appear here." : "Choose All work to see the other sessions."}</p>
        {filter !== "all" ? <Button variant="outline" onClick={() => choose("all")}>Show all work</Button>
          : <Button asChild><a href={`#bots/${bot.id}/chat`}>Open chat</a></Button>}
      </div>}
    </>}
    <div className="bot-actions">
      {cursors.length > 0 && <Button variant="outline" onClick={() => setCursors([])}>Newest sessions</Button>}
      {cursors.length > 0 && <Button variant="outline" onClick={() => setCursors(value => value.slice(0, -1))}>Newer sessions</Button>}
      {read.data?.next_cursor && <Button variant="outline" onClick={() => {
        const next = read.data?.next_cursor
        if (next) setCursors(value => [...value, next])
      }}>Older sessions</Button>}
    </div>
  </div>
}
