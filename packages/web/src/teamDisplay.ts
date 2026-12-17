import type { CommitUser } from "@commit/shared"

export function teamAliasFor(teamId: string | null, aliases: Record<string, string>): string | undefined {
  return teamId && Object.hasOwn(aliases, teamId) ? aliases[teamId] : undefined
}

/** The name people see for a team: the admin alias when set, the raw team id otherwise. */
export function teamLabel(teamId: string | null, aliases: Record<string, string> = {}): string | null {
  return teamAliasFor(teamId, aliases) ?? (teamId || null)
}

/** Admin user search matches names, emails, raw team ids and team aliases. */
export function userSearchText(user: Pick<CommitUser, "name" | "email" | "teamId">, aliases: Record<string, string> = {}): string {
  return `${user.name} ${user.email} ${user.teamId ?? ""} ${teamAliasFor(user.teamId, aliases) ?? ""}`.toLowerCase()
}
