import { useEffect, useRef, useState } from "react"
import { ArrowLeft, Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { listBotOverview, type ListBotOverviewData } from "../generated/api"
import { ReadNotice, ReadState, useBotRead } from "./bot-state"
import { workFilters, workStatusLabels } from "./bot-work"

type OverviewQuery = NonNullable<ListBotOverviewData["query"]>
const scopes = [
  { value: "all", label: "All accessible bots" },
  { value: "mine", label: "Created by me" },
  { value: "shared", label: "Shared with me" },
] satisfies { value: OverviewQuery["scope"]; label: string }[]

export function BotWorkOverview({ route }: { route: string }) {
  const params = new URLSearchParams(route.split("?")[1])
  const scope = scopes.find(item => item.value === params.get("scope"))?.value ?? "all"
  const view = workFilters.find(item => item.value === params.get("view"))?.value ?? "all"
  const search = (params.get("search") ?? "").slice(0, 200)
  const before = params.get("before") || undefined
  const [draft, setDraft] = useState(search)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { document.title = "Bot work · Moyai"; heading.current?.focus() }, [])
  useEffect(() => { setDraft(search) }, [search])
  const read = useBotRead(JSON.stringify([scope, view, search, before]), async signal =>
    (await listBotOverview({ query: { scope, view, search, before, limit: 50 }, signal })).data)
  const destination = (changes: Partial<OverviewQuery>) => {
    const next = new URLSearchParams()
    const values = { scope, view, search, before, ...changes }
    for (const key of ["scope", "view", "search", "before"] as const) {
      const value = values[key]
      if (value && !((key === "scope" || key === "view") && value === "all")) next.set(key, value)
    }
    return `#bots/work${next.size ? `?${next}` : ""}`
  }
  const choose = (changes: Partial<OverviewQuery>) => { location.hash = destination({ before: undefined, ...changes }) }
  return <section className="bots-inventory">
    <header className="bots-heading"><div><h1 ref={heading} tabIndex={-1}>Bot work</h1>
      <p>See the chats and managed sessions of every bot you can use. Open a session to review its work or respond.</p>
    </div><Button variant="outline" asChild><a href="#bots"><ArrowLeft />All bots</a></Button></header>
    <form className="bots-toolbar" onSubmit={event => { event.preventDefault(); choose({ search: draft.trim() }) }}>
      <label className="bots-search"><Search aria-hidden="true" /><Input type="search" aria-label="Search bot work"
        placeholder="Search bots and sessions" maxLength={200} value={draft} onChange={event => setDraft(event.target.value)} /></label>
      <Button type="submit" variant="outline">Search</Button>
      <Select value={scope} onValueChange={value => {
        const selected = scopes.find(item => item.value === value)
        if (selected) choose({ scope: selected.value })
      }}><SelectTrigger aria-label="Filter bot ownership"><SelectValue /></SelectTrigger>
        <SelectContent>{scopes.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
      </Select>
    </form>
    <div className="bot-work-filters" role="group" aria-label="Filter all bot work">
      {workFilters.map(item => <Button key={item.value} variant={view === item.value ? "secondary" : "ghost"}
        aria-pressed={view === item.value} onClick={() => choose({ view: item.value })}>{item.label}</Button>)}
      <Button variant="outline" onClick={read.refresh}>Refresh work</Button>
    </div>
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      {read.data.items.length ? <ul className="bot-work-list" aria-label="Work across bots">{read.data.items.map(item =>
        <li key={item.session_id}><a className="bot-member-row bot-history-row" href={`#${item.session_id}`}>
          <div><strong>{item.bot_name}{item.title !== item.bot_name && <> · {item.title}</>}</strong>
            <p>{item.role === "coordinator" ? "Bot chat" : "Managed session"} · Updated <time dateTime={item.updated_at}>{new Date(item.updated_at).toLocaleString()}</time></p>
            {item.pending_questions > 0 && <p>{item.pending_questions} {item.pending_questions === 1 ? "question" : "questions"} to review</p>}
          </div><span className="bot-work-status" data-status={item.status}>{workStatusLabels[item.status]}</span>
        </a></li>,
      )}</ul> : <div className="bot-empty"><h2>{view === "waiting" ? "No sessions need input" : "No matching work"}</h2>
        <p>{search || view !== "all" || scope !== "all" ? "Clear your filters to see other work." : "Open a bot’s chat to start. Its managed sessions appear here too."}</p>
        {(search || view !== "all" || scope !== "all") && <Button variant="outline"
          onClick={() => choose({ search: "", view: "all", scope: "all" })}>Clear filters</Button>}
      </div>}
    </>}
    <div className="bot-actions">
      {before && <Button variant="outline" asChild><a href={destination({ before: undefined })}>Newest sessions</a></Button>}
      {read.data?.next_cursor && <Button variant="outline" asChild><a href={destination({ before: read.data.next_cursor })}>Older sessions</a></Button>}
    </div>
    <p className="bot-hint">Archived bots and Slack threads are not shown. Slack work stays in its original thread.</p>
  </section>
}
