import React from "react"
import { DropdownMenu } from "radix-ui"
import { Check, ChevronRight, ListFilter, Monitor, Slack, Users } from "lucide-react"
import { Initials } from "../brand"
import {
  availableRecentFilter, matchesRecentFilter, noRecentFilter, recentFilterLabel, recentFilterOptions,
  type FilterRow, type RecentFilter, type RecentFilterOptions,
} from "./recentFilterState"

/** What SessionHistory needs to filter its Recent group and draw the control on its header. */
export interface RecentFilterControl {
  matches(row: FilterRow): boolean
  /** Names the active filter, such as "Mine · Slack". Empty when nothing is filtered. */
  label: string
  menu: React.ReactNode
  onClear(): void
}

function Choice({ value, children }: { value: string; children: React.ReactNode }) {
  return <DropdownMenu.RadioItem value={value}>
    {children}<DropdownMenu.ItemIndicator className="filter-menu-check"><Check size={14} aria-hidden /></DropdownMenu.ItemIndicator>
  </DropdownMenu.RadioItem>
}

export function RecentFilterMenu({ filter, options, teamName, onChange }: {
  filter: RecentFilter; options: RecentFilterOptions; teamName?: string | null; onChange(filter: RecentFilter): void
}) {
  const label = recentFilterLabel(filter, options)
  const setBy = (by: string) => onChange({ ...filter, by: by as RecentFilter["by"] })
  const teamChoice = filter.by === "team" ? "Everyone" : filter.by.startsWith("user:") ? label.split(" · ")[0] : ""
  return <DropdownMenu.Root>
    <DropdownMenu.Trigger className="session-filter" data-active={label ? "" : undefined} title="Filter recent sessions"
      aria-label={label ? `Filter recent sessions, showing ${label}` : "Filter recent sessions"}>
      <ListFilter size={14} aria-hidden />
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content className="menu filter-menu" align="end" sideOffset={4} collisionPadding={8}>
        {options.shared && <>
          <DropdownMenu.Label className="filter-menu-label">Started by</DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={filter.by} onValueChange={setBy}>
            <Choice value="anyone">Anyone</Choice>
            <Choice value="me">Me</Choice>
          </DropdownMenu.RadioGroup>
          {options.people.length > 0 && <DropdownMenu.Sub>
            <DropdownMenu.SubTrigger className="filter-menu-sub">
              Team<small>{teamChoice}</small><ChevronRight size={14} aria-hidden />
            </DropdownMenu.SubTrigger>
            <DropdownMenu.Portal>
              <DropdownMenu.SubContent className="menu filter-menu" sideOffset={6} alignOffset={-5} collisionPadding={8}>
                <DropdownMenu.RadioGroup value={filter.by} onValueChange={setBy}>
                  <Choice value="team"><Users size={15} aria-hidden />Everyone on {teamName || "my team"}</Choice>
                  <DropdownMenu.Separator className="filter-menu-separator" />
                  {options.people.map(person =>
                    <Choice key={person.id} value={`user:${person.id}`}><Initials name={person.name} /><span>{person.name}</span></Choice>)}
                </DropdownMenu.RadioGroup>
              </DropdownMenu.SubContent>
            </DropdownMenu.Portal>
          </DropdownMenu.Sub>}
        </>}
        {options.shared && options.sources && <DropdownMenu.Separator className="filter-menu-separator" />}
        {options.sources && <>
          <DropdownMenu.Label className="filter-menu-label">Where</DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={filter.source} onValueChange={source => onChange({ ...filter, source: source as RecentFilter["source"] })}>
            <Choice value="anywhere">Anywhere</Choice>
            <Choice value="slack"><Slack size={15} aria-hidden />Slack</Choice>
            <Choice value="web"><Monitor size={15} aria-hidden />Web app</Choice>
          </DropdownMenu.RadioGroup>
        </>}
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
}

/** The Recent filter for a session list. Undefined when the list gives it nothing to separate. */
export function useRecentFilter(rows: FilterRow[], team: { id: string | null; name?: string | null }): RecentFilterControl | undefined {
  const [chosen, setChosen] = React.useState(noRecentFilter)
  // Only the session that started a family is filtered, so only those decide what the menu offers.
  const options = React.useMemo(() => {
    const listed = new Set(rows.map(row => row.session.id))
    return recentFilterOptions(rows.filter(({ session }) => !session.parentSessionId || !listed.has(session.parentSessionId)), team.id)
  }, [rows, team.id])
  if (!options.shared && !options.sources) return undefined
  const filter = availableRecentFilter(chosen, options)
  return {
    matches: row => matchesRecentFilter(row, filter, team.id),
    label: recentFilterLabel(filter, options),
    menu: <RecentFilterMenu filter={filter} options={options} teamName={team.name} onChange={setChosen} />,
    onClear: () => setChosen(noRecentFilter),
  }
}
