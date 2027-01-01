import React from "react"
import { DropdownMenu } from "radix-ui"
import { MenuTrigger } from "./MenuTrigger"
import { PageBehind } from "./PageBehind"
import { Check, ChevronRight, Folder, ListFilter, Monitor, Slack, Users } from "lucide-react"
import { Initials } from "../brand"
import type { SessionFolder } from "@moyai/shared"
import {
  availableSessionFilter, matchesSessionFilter, matchesSessionProject, noSessionFilter, sessionFilterLabel, sessionFilterOptions,
  type FilterRow, type SessionFilter, type SessionFilterOptions,
} from "./sessionFilterState"

/** What the sidebar needs to narrow Recent and draw the control beside search. */
export interface SessionFilterControl {
  matches(row: FilterRow): boolean
  /** The project facet alone, present while it narrows: unlike matches, it applies per session, not per family. */
  inProject?(row: FilterRow): boolean
  /** The chosen project when one is, so its section can reveal itself. */
  projectId?: string
  /** The project sections the list should render under this filter. */
  folders: SessionFolder[]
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

export function SessionFilterMenu({ filter, options, teamName, onChange }: {
  filter: SessionFilter; options: SessionFilterOptions; teamName?: string | null; onChange(filter: SessionFilter): void
}) {
  const label = sessionFilterLabel(filter, options)
  const setBy = (by: string) => onChange({ ...filter, by: by as SessionFilter["by"] })
  const teamChoice = filter.by === "team" ? "Everyone" : filter.by.startsWith("user:") ? label.split(" · ")[0] : ""
  return <DropdownMenu.Root>
    <MenuTrigger className="session-filter" data-active={label ? "" : undefined} title="Filter sessions"
      aria-label={label ? `Filter sessions, showing ${label}` : "Filter sessions"}>
      <ListFilter size={14} aria-hidden />
    </MenuTrigger>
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
          <DropdownMenu.RadioGroup value={filter.source} onValueChange={source => onChange({ ...filter, source: source as SessionFilter["source"] })}>
            <Choice value="anywhere">Anywhere</Choice>
            <Choice value="slack"><Slack size={15} aria-hidden />Slack</Choice>
            <Choice value="web"><Monitor size={15} aria-hidden />Web app</Choice>
          </DropdownMenu.RadioGroup>
        </>}
        {/* The same project choices as the board's select, so filtering means one thing in both views. */}
        {options.folders.length > 0 && <>
          {(options.shared || options.sources) && <DropdownMenu.Separator className="filter-menu-separator" />}
          <DropdownMenu.Label className="filter-menu-label">Project</DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={filter.project} onValueChange={project => onChange({ ...filter, project: project as SessionFilter["project"] })}>
            <Choice value="any">All projects</Choice>
            {options.folders.map(folder =>
              <Choice key={folder.id} value={`folder:${folder.id}`}><Folder size={15} aria-hidden /><span>{folder.name}</span></Choice>)}
            <Choice value="none">No project</Choice>
          </DropdownMenu.RadioGroup>
        </>}
        <PageBehind scrim />
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
}

/**
 * The sidebar filter, built from the rows it is about to narrow so the menu offers exactly what they can separate.
 * It yields nothing when those rows give it nothing to separate.
 */
export function useSessionFilter(rows: FilterRow[], team: { id: string | null; name?: string | null }, folders: SessionFolder[] = []): SessionFilterControl | undefined {
  const [chosen, setChosen] = React.useState(noSessionFilter)
  const options = React.useMemo(() => sessionFilterOptions(rows, team.id, folders), [rows, team.id, folders])
  if (!options.shared && !options.sources && !options.folders.length) return undefined
  const filter = availableSessionFilter(chosen, options)
  return {
    matches: row => matchesSessionFilter(row, filter, team.id),
    inProject: filter.project === "any" ? undefined : row => matchesSessionProject(row.session, filter),
    projectId: filter.project.startsWith("folder:") ? filter.project.slice("folder:".length) : undefined,
    label: sessionFilterLabel(filter, options),
    // With one project chosen, only its section renders; non-matching rows outside sections fall to matches.
    folders: filter.project === "any" ? folders : folders.filter(folder => filter.project === `folder:${folder.id}`),
    menu: <SessionFilterMenu filter={filter} options={options} teamName={team.name} onChange={setChosen} />,
    onClear: () => setChosen(noSessionFilter),
  }
}
