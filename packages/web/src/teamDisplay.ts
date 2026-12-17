import type { MoyaiUser } from "@moyai/shared"

/** The name people see for a team: the admin alias when set, the raw team id otherwise. */
export function teamLabel(teamId: string | null, aliases: Record<string, string> = {}): string | null {
  if (!teamId) return null
  return aliases[teamId] ?? teamId
}

/** Admin user search matches names, emails, raw team ids and team aliases. */
export function userSearchText(user: Pick<MoyaiUser, "name" | "email" | "teamId">, aliases: Record<string, string> = {}): string {
  return `${user.name} ${user.email} ${user.teamId ?? ""} ${(user.teamId && aliases[user.teamId]) || ""}`.toLowerCase()
}
