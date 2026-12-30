import type { Session, SessionFolder } from "@moyai/shared"

/** Who started a session, whether it has a Slack conversation (the Slack mark on its row), and its project. */
export type SessionFilter = {
  by: "anyone" | "me" | "team" | `user:${string}`
  source: "anywhere" | "slack" | "web"
  /** "any", "none" for sessions outside every project, or one project's `folder:<id>`. */
  project: "any" | "none" | `folder:${string}`
}
export const noSessionFilter: SessionFilter = { by: "anyone", source: "anywhere", project: "any" }

export type FilterRow = { session: Session; isSlack: boolean }

/** What the menu can offer, from the sessions actually in the list. */
export interface SessionFilterOptions {
  /** Someone else's session is listed, so "Started by" has something to separate. */
  shared: boolean
  /** Teammates with a listed session, by name. */
  people: { id: string; name: string }[]
  /** Both Slack and web sessions are listed. */
  sources: boolean
  /** Every project, matching the board's project choices. */
  folders: { id: string; name: string }[]
}

// A session shared with this person carries its owner's user and team.
const onTeam = (session: Session, teamId: string | null) => Boolean(session.sharedBy && teamId && session.teamId === teamId)

export function sessionFilterOptions(rows: FilterRow[], teamId: string | null, folders: readonly SessionFolder[] = []): SessionFilterOptions {
  const people = new Map<string, string>()
  for (const { session } of rows) if (onTeam(session, teamId)) people.set(session.userId, session.sharedBy!)
  return {
    shared: rows.some(row => row.session.sharedBy),
    people: [...people].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    sources: rows.some(row => row.isSlack) && rows.some(row => !row.isSlack),
    folders: folders.map(({ id, name }) => ({ id, name })),
  }
}

/** The project facet alone: where a session is filed, applied per session rather than per family. */
export function matchesSessionProject(session: Session, filter: SessionFilter) {
  return filter.project === "none" ? !session.folderId : filter.project === "any" || filter.project === `folder:${session.folderId}`
}

export function matchesSessionFilter({ session, isSlack }: FilterRow, filter: SessionFilter, teamId: string | null) {
  if (filter.source !== "anywhere" && isSlack !== (filter.source === "slack")) return false
  if (!matchesSessionProject(session, filter)) return false
  switch (filter.by) {
    case "anyone": return true
    case "me": return !session.sharedBy
    case "team": return !session.sharedBy || onTeam(session, teamId)
    default: return Boolean(session.sharedBy) && filter.by === `user:${session.userId}`
  }
}

/** A choice the list can no longer offer, such as a teammate whose sessions left it, stops filtering. */
export function availableSessionFilter(filter: SessionFilter, options: SessionFilterOptions): SessionFilter {
  const known = filter.by === "anyone" || (options.shared && filter.by === "me")
    || (options.people.length > 0 && (filter.by === "team" || options.people.some(person => filter.by === `user:${person.id}`)))
  const project = filter.project === "any"
    || (options.folders.length > 0 && (filter.project === "none" || options.folders.some(folder => filter.project === `folder:${folder.id}`)))
  return { by: known ? filter.by : "anyone", source: options.sources ? filter.source : "anywhere", project: project ? filter.project : "any" }
}

export function sessionFilterLabel(filter: SessionFilter, options: SessionFilterOptions) {
  const by = filter.by === "anyone" ? "" : filter.by === "me" ? "Mine" : filter.by === "team" ? "Team"
    : options.people.find(person => filter.by === `user:${person.id}`)?.name ?? ""
  const source = { anywhere: "", slack: "Slack", web: "Web" }[filter.source]
  const project = filter.project === "any" ? "" : filter.project === "none" ? "No project"
    : options.folders.find(folder => filter.project === `folder:${folder.id}`)?.name ?? ""
  return [by, source, project].filter(Boolean).join(" · ")
}
