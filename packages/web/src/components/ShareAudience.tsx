import React from "react"
import { Building2, Check, ChevronDown, Lock, UserRound, Users } from "lucide-react"
import { DropdownMenu } from "radix-ui"
import { MenuTrigger } from "./MenuTrigger"
import { PageBehind } from "./PageBehind"
import { useQuery } from "@tanstack/react-query"
import type { SharingGroups } from "@moyai/shared"
import { api } from "../v2-api"
import "./share-audience.css"

export type Audience = { kind: "me" | "people" } | { kind: "teams"; teamIds: readonly string[] } | { kind: "organization"; id: string }
  // Bots shared before teams and organizations could be chosen. Shown until changed, never offered.
  | { kind: "my-team" | "everyone" }

export function useSharingGroups() {
  return useQuery({ queryKey: ["sharing-groups"], queryFn: ({ signal }) => api.sharingGroups(signal), staleTime: 60_000 })
}

export function organizationName(id: string, groups?: SharingGroups) {
  return groups?.organizations.find(item => item.id === id)?.name ?? "Another organization"
}

/** "support, Design and 2 more". Teams the viewer is not in have no name here. */
export function teamNames(ids: readonly string[], groups?: SharingGroups) {
  const known = ids.flatMap(id => groups?.teams.find(team => team.id === id)?.name ?? [])
  const shown = known.slice(0, 3)
  const more = ids.length - shown.length
  if (!shown.length) return ids.length === 1 ? "1 team" : `${ids.length} teams`
  return shown.join(", ") + (more ? ` and ${more} more` : "")
}

export function sameAudience(a: Audience, b: Audience) {
  const key = (value: Audience) => value.kind === "teams" ? [...value.teamIds].sort().join("\n") : value.kind === "organization" ? value.id : ""
  return a.kind === b.kind && key(a) === key(b)
}

const icons = { me: Lock, people: UserRound, teams: Users, "my-team": Users, organization: Building2, everyone: Building2 }
const labels = { me: "Only me", people: "Specific people", teams: "Certain teams", "my-team": "My team", everyone: "Everyone" }

/** Who something is shared with: one level, then which teams when that is the level. */
export function ShareAudience({ value, onChange, onTeamsClosed, help, people, meLabel = labels.me, disabled }: {
  value: Audience
  onChange: (next: Audience) => void
  /** The team list closed, for screens that save without a button. */
  onTeamsClosed?: () => void
  help: Record<Audience["kind"], string>
  /** Also offer naming people one by one. */
  people?: boolean
  meLabel?: string
  disabled?: boolean
}) {
  const query = useSharingGroups()
  const groups = query.data
  const label = value.kind === "organization" ? organizationName(value.id, groups) : value.kind === "me" ? meLabel : labels[value.kind]
  const Icon = icons[value.kind]
  const organizations = groups?.organizations ?? []
  const options: { key: string; label: string; audience: Audience }[] = [
    { key: "me", label: meLabel, audience: { kind: "me" } },
    ...(people ? [{ key: "people", label: labels.people, audience: { kind: "people" as const } }] : []),
    { key: "teams", label: labels.teams, audience: { kind: "teams", teamIds: value.kind === "teams" ? value.teamIds : [] } },
    ...organizations.map(item => ({ key: "organization:" + item.id, label: item.name, audience: { kind: "organization" as const, id: item.id } })),
    ...(value.kind === "organization" && !organizations.some(item => item.id === value.id) ? [{ key: "organization:" + value.id, label, audience: value }] : []),
    ...(value.kind === "my-team" || value.kind === "everyone" ? [{ key: value.kind, label, audience: value }] : []),
  ]
  const selected = value.kind === "organization" ? "organization:" + value.id : value.kind
  return <div className="share-audience">
    <strong id="share-audience-label">Who can use it</strong>
    <div className="share-level">
      <span className="share-icon" aria-hidden><Icon size={19} /></span>
      <div>
        <DropdownMenu.Root>
          <MenuTrigger className="share-level-trigger" aria-label={`Who can use it, ${label}`} disabled={disabled}>
            <span>{label}</span><ChevronDown size={15} aria-hidden /></MenuTrigger>
          <DropdownMenu.Portal><DropdownMenu.Content className="menu share-menu" align="start" sideOffset={34} collisionPadding={8}>
            <DropdownMenu.RadioGroup value={selected} onValueChange={key => {
              const next = options.find(option => option.key === key)
              if (next && key !== selected) onChange(next.audience)
            }}>
              {options.map(option => <DropdownMenu.RadioItem key={option.key} value={option.key}>
                <span className="share-check"><DropdownMenu.ItemIndicator><Check size={16} aria-hidden /></DropdownMenu.ItemIndicator></span>{option.label}
              </DropdownMenu.RadioItem>)}
            </DropdownMenu.RadioGroup>
            <PageBehind scrim />
          </DropdownMenu.Content></DropdownMenu.Portal>
        </DropdownMenu.Root>
        <p role="status">{help[value.kind]}</p>
      </div>
    </div>
    {value.kind === "teams" && <TeamPicker ids={value.teamIds} groups={groups} loading={query.isPending} disabled={disabled}
      onChange={teamIds => onChange({ kind: "teams", teamIds })} onClosed={onTeamsClosed} />}
    {query.isError && <p className="share-note"><span>Couldn’t load your teams and organizations.</span>
      <button type="button" onClick={() => void query.refetch()}>Retry</button></p>}
  </div>
}

function TeamPicker({ ids, groups, loading, disabled, onChange, onClosed }: {
  ids: readonly string[]; groups?: SharingGroups; loading: boolean; disabled?: boolean
  onChange: (ids: string[]) => void; onClosed?: () => void
}) {
  // A team the person has left stays listed while it is on the share, so they can take it off.
  const [kept] = React.useState(ids)
  const teams = [...groups?.teams ?? [], ...(groups ? kept.filter(id => !groups.teams.some(team => team.id === id)).map(id => ({ id, name: `${id} (not your team)` })) : [])]
  return <DropdownMenu.Root onOpenChange={open => { if (!open) onClosed?.() }}>
    <MenuTrigger className="search-select share-teams-trigger" aria-label={`Teams, ${ids.length ? teamNames(ids, groups) : "none chosen"}`} disabled={disabled}>
      <span className="select-value" data-empty={!ids.length || undefined}>{ids.length ? teamNames(ids, groups) : "Choose teams"}</span><ChevronDown size={15} aria-hidden />
    </MenuTrigger>
    <DropdownMenu.Portal><DropdownMenu.Content className="menu share-teams" align="start" sideOffset={6} collisionPadding={8}>
      {teams.map(team => <DropdownMenu.CheckboxItem key={team.id} checked={ids.includes(team.id)} title={team.id}
        onSelect={event => event.preventDefault()}
        onCheckedChange={checked => onChange(checked ? [...ids, team.id] : ids.filter(id => id !== team.id))}>
        <span className="share-box" aria-hidden><Check size={13} strokeWidth={3} /></span>{team.name}
      </DropdownMenu.CheckboxItem>)}
      {!teams.length && <p>{loading ? "Loading your teams…" : "You’re not in any teams."}</p>}
      <PageBehind scrim />
    </DropdownMenu.Content></DropdownMenu.Portal>
  </DropdownMenu.Root>
}
