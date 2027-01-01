import type React from "react"
import { Building2, Globe, UserRound, Users } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import type { CatalogAudience, CatalogScope, CatalogScopeFilter } from "@moyai/shared"
import { api } from "../v2-api"
import { useSharingGroups } from "./ShareAudience"
// The same tabs, chips and badges as Knowledge, so every customization reads the same way.
import "./knowledge.css"

const labels = { all: "All", personal: "Personal", team: "Teams", org: "Organizations", global: "Global" }
const icons = { personal: UserRound, team: Users, org: Building2, global: Globe }
const tabs = Object.keys(labels) as CatalogScopeFilter["scope"][]

/** Who each skill and MCP server is shared with on the gateway. Undefined until it loads, and when it can't. */
export function useCatalogScopes() {
  return useQuery({ queryKey: ["catalog-scopes"], queryFn: ({ signal }) => api.catalogScopes(signal), staleTime: 60_000, retry: false })
}

function viewAudience(filter: CatalogScopeFilter, what: string, name?: string) {
  switch (filter.scope) {
    case "all": return `Personal ${what} are not shared with a team or with everyone. Team and organization ${what} are shared with their members. Global ${what} are available to everyone.`
    case "personal": return `These ${what} are not shared with any of your teams or with everyone. The gateway can still grant one to other people directly.`
    case "team": return name ? `Shared with everyone on the ${name} team.` : "Shared with members of each team."
    case "org": return name ? `Shared with everyone in ${name}.` : "Shared with everyone in each organization."
    case "global": return "Available to everyone on the gateway."
  }
}

/** Scope tabs, the search beside them, one chip per team or organization, and a line saying who sees the view. */
export function ScopeToolbar({ what, filter, onFilter, ready, partial, failed, retry, hint, children }: {
  /** Plural noun for the list, e.g. "skills". */
  what: string
  filter: CatalogScopeFilter; onFilter: (next: CatalogScopeFilter) => void
  /** Sharing has loaded, so the scopes other than All can be shown. */
  ready: boolean; failed?: boolean; retry?: () => void
  /** Some grants could not be read, so items without a badge have an unknown audience. */
  partial?: boolean
  hint?: string
  children: React.ReactNode
}) {
  const groups = useSharingGroups().data
  const options = filter.scope === "team" ? groups?.teams ?? [] : filter.scope === "org" ? groups?.organizations ?? [] : []
  const current = options.find(item => item.id === filter.id)
  return <>
    <div className="knowledge-toolbar">
      <nav aria-label={`${what} by who can use them`}>{tabs.map(scope =>
        <button key={scope} aria-pressed={scope === filter.scope} disabled={scope !== "all" && !ready}
          style={scope !== "all" && !ready ? { opacity: .5, cursor: "default" } : undefined}
          onClick={() => onFilter({ scope })}>{labels[scope]}</button>)}</nav>
      {children}
    </div>
    {options.length > 0 && <div className="knowledge-chips">
      <button aria-pressed={!filter.id} onClick={() => onFilter({ scope: filter.scope })}>All {labels[filter.scope].toLowerCase()}</button>
      {options.map(item => <button key={item.id} aria-pressed={filter.id === item.id}
        onClick={() => onFilter({ scope: filter.scope, id: item.id })}>{item.name}</button>)}
    </div>}
    <p className="knowledge-info">
      {failed ? <>Couldn’t load who these {what} are shared with. {retry && <button onClick={retry}>Try again</button>}</>
        : viewAudience(filter, what, current?.name)}
      {partial && ` Some ${what} have no badge because who they are shared with isn’t known here.`}
      {hint && " " + hint}
    </p>
  </>
}

function badgeText(audiences: readonly CatalogAudience[]) {
  const [widest] = audiences
  if (widest.scope === "global") return "Global"
  if (widest.scope === "personal") return "Personal"
  const same = audiences.filter(item => item.scope === widest.scope)
  const fallback = widest.scope === "team" ? "Team" : "Organization"
  return (widest.name ?? fallback) + (same.length > 1 ? ` +${same.length - 1}` : "")
}

const reach: Record<CatalogScope, string> = {
  global: "Everyone on the gateway", org: "Organization", team: "Team", personal: "Not shared with a team or everyone",
}

/** The widest audience an item reaches, with every audience in its tooltip. */
export function ScopeBadge({ audiences }: { audiences: readonly CatalogAudience[] | undefined }) {
  if (!audiences) return null
  const Icon = icons[audiences[0].scope]
  const title = audiences.map(item => item.name ? `${reach[item.scope]}: ${item.name}` : reach[item.scope]).join("\n")
  return <span className={`knowledge-badge ${audiences[0].scope === "personal" ? "readonly" : "editable"}`} title={title} style={{ gap: 5, maxWidth: 180 }}>
    <Icon size={12} aria-hidden style={{ flex: "none" }} />
    <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{badgeText(audiences)}</span>
  </span>
}
