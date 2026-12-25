import React from "react"
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query"
import { Building2, Globe, Inbox, LockKeyhole, Search, Send, Users, type LucideIcon } from "lucide-react"
import { Link } from "react-router"
import { Button } from "@/components/ui/button"
import { appRouteUrl, type ArtifactRoute } from "../appRoute"
import { api } from "../v2-api"
import { ArtifactCover, ArtifactViewer, type ArtifactCache, type ArtifactItem } from "./Artifacts"
import { ErrorNotice, errorMessage } from "./ManagementUI"
import "./artifact-library.css"

type Library = { artifacts: ArtifactItem[]; next_offset: number | null }

const personName = (id?: string | null, email?: string | null) => email?.split("@")[0] || id || "Unknown"

/** A `from:person` token in the search narrows the list to one creator; the rest searches titles. */
function parseQuery(q: string): { search: string; owner: string | null } {
  const owner = /(?:^|\s)from:(\S+)/i.exec(q)?.[1] ?? null
  return { search: q.replace(/(?:^|\s)from:\S*/gi, " ").trim(), owner }
}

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

function useLibrary(owner: string | null, search: string, enabled: boolean) {
  return useInfiniteQuery({
    enabled,
    queryKey: ["artifacts", owner, search],
    queryFn: ({ pageParam, signal }) => api.artifact<Library>("?" + new URLSearchParams({
      search, offset: String(pageParam), ...(owner && { owner }),
    }), { signal }),
    initialPageParam: 0,
    getNextPageParam: page => page.next_offset,
    // Typing narrows the list in place.
    placeholderData: (previous, query) => query?.queryKey[1] === owner ? previous : undefined,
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
  const settled = useSettled(route.q) || ""
  const { search, owner } = parseQuery(settled)
  // A link to one page opens it alone. The list loads only when asked for.
  const [linked, setLinked] = React.useState(!!route.artifactId)
  // Reaching the list any way, including browser Back, ends that.
  if (linked && !route.artifactId) setLinked(false)
  const alone = linked && !!route.artifactId
  const library = useLibrary(owner, search, !alone)
  const rows = library.data?.rows ?? []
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

  const label = "Search artifacts"
  let day = ""
  return <div className="artifact-library" data-open={route.artifactId ? true : undefined} data-expanded={(expanded && !!selected) || undefined}>
    {!alone && <section className="artifact-list" aria-label="Artifacts" onKeyDown={step}>
      <label className="management-search"><Search size={16} aria-hidden="true" />
        <input ref={input} type="search" autoComplete="off" aria-label={label} placeholder={label} title="from:person narrows to one creator" value={route.q}
          onChange={event => navigate({ ...route, artifactId: null, q: event.target.value }, { replace: true })} /></label>
      <div className="artifact-rows" ref={list}>
        {rows.map(item => {
          const [group, time] = updated(item.updated_at)
          const heading = group !== day && (day = group)
          return <React.Fragment key={item.artifact_id}>
            {heading && <h3>{heading}</h3>}
            <Row item={item} covers={covers} time={time} selected={item.artifact_id === selected}
              to={appRouteUrl({ ...route, artifactId: item.artifact_id })} />
          </React.Fragment>
        })}
        {library.error ? <ErrorNotice>{errorMessage(library.error)} <Button variant="ghost"
          onClick={() => void (library.isFetchNextPageError ? library.fetchNextPage() : library.refetch())}>Retry</Button></ErrorNotice>
          : library.isFetchingNextPage || (!rows.length && (library.isFetching || settled !== route.q)) ? <p role="status">Loading artifacts…</p>
          : library.hasNextPage && !library.isPlaceholderData ? <LoadMore key={settled + ":" + library.data?.pages} load={() => void library.fetchNextPage()} />
          : !rows.length && <p>{route.q ? "No matching artifacts." : "Pages you publish or can open will appear here."}</p>}
      </div>
    </section>}
    {selected ? <ArtifactViewer key={selected} id={selected} items={alone ? undefined : rows.map(item => item.artifact_id)}
      select={artifactId => navigate({ ...route, artifactId }, { replace: true })}
      close={() => navigate({ ...route, artifactId: null })}
      library={{ more: library.hasNextPage, expanded: alone || expanded, onExpand: () => alone ? setLinked(false) : setExpanded(!expanded),
        onShared: () => void queries.invalidateQueries({ queryKey: ["artifacts"] }) }} />
      : <div className="artifact-viewer" />}
  </div>
}

function Row({ item, covers, time, selected, to }: {
  item: ArtifactItem; covers: ArtifactCache; time: string; selected: boolean; to: string
}) {
  const [Icon, label] = access(item)
  return <Link className="artifact-row" data-artifact={item.artifact_id} to={to} aria-current={selected || undefined}>
    <ArtifactCover item={item} cache={covers} />
    <span className="artifact-row-copy">
      <strong>{item.title}</strong>
      <small>
        <span title={item.owner_user_email ?? undefined}>{personName(item.owner_user_id, item.owner_user_email)}</span>·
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
