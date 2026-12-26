import type { AuthUser } from "./auth.js"
import { SignInRequired } from "../gateway/login.js"

/** Tells LiteLLM which of the login's teams a request belongs to. */
export const TEAM_HEADER = "x-litellm-team-id"
const TEAM_CHECK_MS = 10_000
const TEAM_CHECKS_AT_ONCE = 10

/** The team LiteLLM accepted for this account, which its requests name. */
export function confirmedTeam(user: AuthUser): string | undefined {
  return user.teams?.find(team => team === user.teamId)
}

/** Whether a renewed login still has the account's team. Without a confirmed team, LiteLLM picks from the groups, so the first must not change. */
export function keepsTeam(user: AuthUser, groups: string[]): boolean {
  const team = confirmedTeam(user)
  return team ? groups.includes(team) : (groups[0] ?? null) === user.teamId
}

/**
 * The account to sign in to. With no confirmed team, the first group is the team. Otherwise only confirmed teams
 * count: the one the person asked for, else the one they used last, else the first.
 */
export function pickTeam({ groups, confirmed, wanted, lastAccount, accountId }: {
  groups: string[]
  /** The groups LiteLLM accepts as teams, from `gatewayTeams`. */
  confirmed: string[]
  wanted: string | undefined
  lastAccount: string | undefined
  accountId: (teamId: string) => string
}): { teamId: string | null; teams?: string[] } {
  const first = groups[0] ?? null
  if (wanted && !(confirmed.length ? confirmed.includes(wanted) : wanted === first)) {
    throw new SignInRequired("Your sign-in cannot use this team.")
  }
  if (!confirmed.length) return { teamId: first }
  return { teamId: wanted ?? confirmed.find(team => accountId(team) === lastAccount) ?? confirmed[0], teams: confirmed }
}

/** The groups LiteLLM accepts as teams for this login. Throws when LiteLLM cannot answer. */
export async function gatewayTeams(gatewayRoot: string, bearer: string, groups: string[]): Promise<string[]> {
  const deadline = AbortSignal.timeout(TEAM_CHECK_MS)
  const status = async (path: string, team?: string) => {
    const response = await fetch(gatewayRoot + path, {
      headers: { authorization: `Bearer ${bearer}`, ...(team && { [TEAM_HEADER]: team }) }, signal: deadline, redirect: "error",
    })
    await response.body?.cancel()
    if (response.status === 429 || response.status >= 500) throw new Error(`LiteLLM answered ${response.status}.`)
    return response.status
  }
  // LiteLLM can be set to create any team the header names, so ask whether the team exists before naming it there.
  const accepts = async (team: string) =>
    await status(`/team/info?${new URLSearchParams({ team_id: team, include_members: "false", key_limit: "1" })}`) !== 404
    && await status("/v1/models", team) === 200
  const teams: string[] = []
  for (let i = 0; i < groups.length; i += TEAM_CHECKS_AT_ONCE) {
    const batch = groups.slice(i, i + TEAM_CHECKS_AT_ONCE)
    const accepted = await Promise.all(batch.map(accepts))
    teams.push(...batch.filter((_, index) => accepted[index]))
  }
  return teams
}
