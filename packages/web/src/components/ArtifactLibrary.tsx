import React from "react"
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query"
import { Building2, Globe, Inbox, Layers, LockKeyhole, Search, Send, User, Users, type LucideIcon } from "lucide-react"
import { Link } from "react-router"
import { Button } from "@/components/ui/button"
import { appRouteUrl, type ArtifactRoute, type ArtifactView } from "../appRoute"
import { Initials } from "../brand"
import { api } from "../v2-api"
import { ArtifactCover, ArtifactViewer, type ArtifactCache, type ArtifactItem } from "./Artifacts"
import { ErrorNotice, errorMessage } from "./ManagementUI"
import { SidebarPane } from "./Sidebar"
import "./artifact-library.css"

type Library = { artifacts: ArtifactItem[]; next_offset: number | null }

const sections: readonly (readonly [ArtifactView, string, LucideIcon, string])[] = [
  ["all", "All", Layers, "Pages you publish or have access to will appear here."],
  ["mine", "Created by me", User, "Pages you publish will appear here."],
  ["shared-by-me", "Shared by me", Send, "Pages you share will appear here."],
  ["shared-with-me", "Shared with me", Inbox, "Pages sent to you or your team will appear here."],
  ["everyone", "Open to everyone", Globe, "Pages open to everyone on this gateway will appear here."],
]

const personName = (id?: string | null, email?: string | null) => email?.split("@")[0] || id || "Unknown"

/** Who can open a page, or how it reached this person. */
function access(item: ArtifactItem): [LucideIcon, string] {
  if (item.shared_via?.kind === "direct") return [Inbox, "Sent to you"]
  if (item.shared_via) return [Users, item.shared_via.team_alias || "Your team"]
  switch (item.visibility) {
    case "everyone": return [Globe, "Everyone"]
    case "public": return [Globe, "Public"]
    case "org": return [Building2, "Organization"]
    case "team": return [Users, "Team"]
  }
  const [first, ...rest] = item.shared_with.map(person => personName(person.user_id, person.user_email))
  return first ? [Send, first + (rest.length ? ` +${rest.length}` : "")] : [LockKeyhole, "Private"]
}

function updated(value: string | null): [day: string, label: string] {
  if (!value) return ["Earlier", ""]
  const date = new Date(value), now = new Date()
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  const day = date.toDateString() === now.toDateString() ? "Today" : date.toDateString() === yesterday.toDateString() ? "Yesterday" : "Earlier"
  return [day, day !== "Earlier" ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric", year: date.getFullYear() === now.getFullYear() ? undefined : "numeric" })]
}

function useLibrary(view: ArtifactView, owner: string | null, search: string) {
  return useInfiniteQuery({
    queryKey: ["artifacts", view, owner, search],
    queryFn: ({ pageParam, signal }) => api.artifact<Library>("?" + new URLSearchParams({
      view, search, offset: String(pageParam), ...(owner && { owner }),
    }), { signal }),
    initialPageParam: 0,
    getNextPageParam: page => page.next_offset,
    // Typing narrows the list in place. Another section starts empty.
    placeholderData: (previous, query) => query?.queryKey[1] === view && query.queryKey[2] === owner ? previous : undefined,
    // A page can move between offsets while the list loads.
    select: data => ({
      pages: data.pages.length,
      rows: [...new Map(data.pages.flatMap(page => page.artifacts).map(item => [item.artifact_id, item])).values()],
    }),
  })
}

/** The query once typing pauses. Clearing it takes effect at once. */
function useSettled(query: string) {
  const [settled, setSettled] = React.useState(query)
  React.useEffect(() => {
    const timer = window.setTimeout(() => setSettled(query), query ? 180 : 0)
    return () => clearTimeout(timer)
  }, [query])
  return query && settled
}

function useWide() {
  const [query] = React.useState(() => window.matchMedia("(min-width: 901px)"))
  return React.useSyncExternalStore(changed => {
    query.addEventListener("change", changed)
    return () => query.removeEventListener("change", changed)
  }, () => query.matches)
}

export function ArtifactLibrary({ route, navigate }: {
  route: ArtifactRoute; navigate: (route: ArtifactRoute, options?: { replace?: boolean }) => void
}) {
  const queries = useQueryClient()
  const search = useSettled(route.q)
  const library = useLibrary(route.view, route.owner, search)
  const rows = library.data?.rows ?? []
  const people = usePeople(route.owner)
  const wide = useWide()
  const [covers] = React.useState<ArtifactCache>(() => new Map())
  const [expanded, setExpanded] = React.useState(false)
  const input = React.useRef<HTMLInputElement>(null)
  const list = React.useRef<HTMLDivElement>(null)
  // On a wide screen the newest page previews until one is chosen.
  const selected = route.artifactId ?? (wide ? rows[0]?.artifact_id : undefined)

  React.useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable], [role=dialog]")) return
      event.preventDefault()
      input.current?.focus()
    }
    window.addEventListener("keydown", focusSearch)
    return () => window.removeEventListener("keydown", focusSearch)
  }, [])

  function step(event: React.KeyboardEvent) {
    if ((event.key !== "ArrowDown" && event.key !== "ArrowUp") || event.nativeEvent.isComposing) return
    const index = rows.findIndex(item => item.artifact_id === selected)
    const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)]
    event.preventDefault()
    if (!next) return
    navigate({ ...route, artifactId: next.artifact_id }, { replace: true })
    const link = list.current?.querySelector<HTMLElement>(`[data-artifact="${next.artifact_id}"]`)
    if (event.target === input.current) link?.scrollIntoView({ block: "nearest" })
    else link?.focus()
  }

  const section = sections.find(([view]) => view === route.view)!
  const owner = people.find(person => person.id === route.owner)
  const scope = (view: ArtifactView, person: string | null) => appRouteUrl({ tab: "artifacts", artifactId: null, q: "", view, owner: person })
  const label = owner ? `Search from ${owner.name}` : route.view === "all" ? "Search artifacts" : `Search ${section[1].toLowerCase()}`
  let day = ""
  return <div className="artifact-library" data-open={route.artifactId ? true : undefined} data-expanded={(expanded && !!selected) || undefined}>
    <SidebarPane title="Artifacts" className="artifact-nav" header={<h2>Artifacts</h2>}>
      {sections.map(([view, name, Icon]) => <Link key={view} className="sidebar-link" to={scope(view, null)}
        aria-current={!route.owner && route.view === view ? "page" : undefined}><Icon size={16} aria-hidden />{name}</Link>)}
      {people.length > 0 && <h3>People</h3>}
      {people.map(person => <Link key={person.id} className="sidebar-link" to={scope("all", person.id)} title={person.email ?? person.id}
        aria-current={route.owner === person.id ? "page" : undefined}><Initials name={person.name} /><span>{person.name}</span></Link>)}
    </SidebarPane>
    <section className="artifact-list" aria-label={owner ? `Artifacts from ${owner.name}` : section[1]} onKeyDown={step}>
      <LibrarySearch input={input} label={label}
        search={q => navigate({ ...route, artifactId: null, q }, { replace: true })} />
      <div className="artifact-rows" ref={list}>
        {rows.map(item => {
          const [group, time] = updated(item.updated_at)
          const heading = group !== day && (day = group)
          return <React.Fragment key={item.artifact_id}>
            {heading && <h3>{heading}</h3>}
            <Row item={item} covers={covers} time={time} selected={item.artifact_id === selected}
              byline={route.view !== "mine" && route.view !== "shared-by-me"} to={appRouteUrl({ ...route, artifactId: item.artifact_id })} />
          </React.Fragment>
        })}
        {library.error ? <ErrorNotice>{errorMessage(library.error)} <Button variant="ghost"
          onClick={() => void (library.isFetchNextPageError ? library.fetchNextPage() : library.refetch())}>Retry</Button></ErrorNotice>
          : library.isFetching && !library.isPlaceholderData && (!rows.length || library.isFetchingNextPage) ? <p role="status">Loading artifacts…</p>
          : library.hasNextPage && !library.isPlaceholderData ? <LoadMore key={search + ":" + library.data?.pages} load={() => void library.fetchNextPage()} />
          : !rows.length && <p>{route.q ? "No matching artifacts." : route.owner ? "No artifacts from this person." : section[3]}</p>}
      </div>
    </section>
    {selected ? <ArtifactViewer key={selected} id={selected} items={rows.map(item => item.artifact_id)}
      select={artifactId => navigate({ ...route, artifactId }, { replace: true })}
      close={() => navigate({ ...route, artifactId: null })}
      library={{ more: library.hasNextPage, expanded, onExpand: () => setExpanded(!expanded),
        onShared: () => void queries.invalidateQueries({ queryKey: ["artifacts"] }) }} />
      : <div className="artifact-viewer" />}
  </div>
}

/**
 * Keeps its own text because the route renders a moment after the URL changes, which would drop letters typed
 * in between. The URL is always current, so any other change to its query replaces the text.
 */
function LibrarySearch({ input, label, search }: {
  input: React.RefObject<HTMLInputElement | null>; label: string; search: (query: string) => void
}) {
  const inUrl = () => new URLSearchParams(window.location.search).get("q") ?? ""
  const [text, setText] = React.useState(inUrl)
  const sent = React.useRef(text)
  React.useEffect(() => {
    if (inUrl() !== sent.current) setText(sent.current = inUrl())
  })
  return <label className="management-search"><Search size={16} aria-hidden="true" />
    <input ref={input} type="search" autoComplete="off" aria-label={label} placeholder={label} value={text}
      onChange={event => {
        setText(sent.current = event.target.value)
        search(event.target.value)
      }} /></label>
}

/** People who own the newest pages this person can open, plus the one being filtered on. */
function usePeople(owner: string | null) {
  const { data } = useLibrary("all", null, "")
  const people = new Map<string, { id: string; name: string; email?: string | null }>()
  for (const { owner_user_id: id, owner_user_email: email } of data?.rows ?? []) {
    if (id && !people.has(id)) people.set(id, { id, name: personName(id, email), email })
  }
  if (owner && !people.has(owner)) people.set(owner, { id: owner, name: owner })
  return [...people.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function Row({ item, covers, time, selected, byline, to }: {
  item: ArtifactItem; covers: ArtifactCache; time: string; selected: boolean; byline: boolean; to: string
}) {
  const [Icon, label] = access(item)
  return <Link className="artifact-row" data-artifact={item.artifact_id} to={to} aria-current={selected || undefined}>
    <ArtifactCover item={item} cache={covers} />
    <span className="artifact-row-copy">
      <strong>{item.title}</strong>
      <small>
        {byline && <><span title={item.owner_user_email ?? undefined}>{personName(item.owner_user_id, item.owner_user_email)}</span>·</>}
        <Icon size={12} aria-hidden /><span title={item.shared_with.map(person => person.user_email ?? person.user_id).join(", ") || undefined}>{label}</span>
        <time dateTime={item.updated_at ?? undefined}>{time}</time>
      </small>
    </span>
  </Link>
}

/** Loads the next page when it scrolls into view. Keyed by search and page count, so a page with no matches moves on by itself. */
function LoadMore({ load }: { load: () => void }) {
  const button = React.useRef<HTMLButtonElement>(null)
  const latest = React.useRef(load)
  React.useEffect(() => { latest.current = load })
  React.useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) latest.current() })
    observer.observe(button.current!)
    return () => observer.disconnect()
  }, [])
  return <Button ref={button} variant="ghost" onClick={load}>Load more</Button>
}
