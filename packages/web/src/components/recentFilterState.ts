import type { Session } from "@moyai/shared"

/** Who started a session, and whether it has a Slack conversation (the Slack mark on its row). `user:<id>` is one teammate. */
export type RecentFilter = { by: "anyone" | "me" | "team" | `user:${string}`; source: "anywhere" | "slack" | "web" }
export const noRecentFilter: RecentFilter = { by: "anyone", source: "anywhere" }

export type FilterRow = { session: Session; isSlack: boolean }

/** What the menu can offer, from the sessions actually in the list. */
export interface RecentFilterOptions {
  /** Someone else's session is listed, so "Started by" has something to separate. */
  shared: boolean
  /** Teammates with a listed session, by name. */
  people: { id: string; name: string }[]
  /** Both Slack and web sessions are listed. */
  sources: boolean
}

// A session shared with this person carries its owner's user and team.
const onTeam = (session: Session, teamId: string | null) => Boolean(session.sharedBy && teamId && session.teamId === teamId)

export function recentFilterOptions(rows: FilterRow[], teamId: string | null): RecentFilterOptions {
  const people = new Map<string, string>()
  for (const { session } of rows) if (onTeam(session, teamId)) people.set(session.userId, session.sharedBy!)
  return {
    shared: rows.some(row => row.session.sharedBy),
    people: [...people].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    sources: rows.some(row => row.isSlack) && rows.some(row => !row.isSlack),
  }
}

export function matchesRecentFilter({ session, isSlack }: FilterRow, filter: RecentFilter, teamId: string | null) {
  if (filter.source !== "anywhere" && isSlack !== (filter.source === "slack")) return false
  switch (filter.by) {
    case "anyone": return true
    case "me": return !session.sharedBy
    case "team": return !session.sharedBy || onTeam(session, teamId)
    default: return Boolean(session.sharedBy) && filter.by === `user:${session.userId}`
  }
}

/** A choice the list can no longer offer, such as a teammate whose sessions left it, stops filtering. */
export function availableRecentFilter(filter: RecentFilter, options: RecentFilterOptions): RecentFilter {
  const known = filter.by === "anyone" || (options.shared && filter.by === "me")
    || (options.people.length > 0 && (filter.by === "team" || options.people.some(person => filter.by === `user:${person.id}`)))
  return { by: known ? filter.by : "anyone", source: options.sources ? filter.source : "anywhere" }
}

export function recentFilterLabel(filter: RecentFilter, options: RecentFilterOptions) {
  const by = filter.by === "anyone" ? "" : filter.by === "me" ? "Mine" : filter.by === "team" ? "Team"
    : options.people.find(person => filter.by === `user:${person.id}`)?.name ?? ""
  const source = { anywhere: "", slack: "Slack", web: "Web" }[filter.source]
  return [by, source].filter(Boolean).join(" · ")
}
