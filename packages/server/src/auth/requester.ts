import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { usesDirectory, type AuthUser } from "./auth.js"

export interface Requester { userId: string; teamId: string | null }

/** Resolves a directory row's stable subject to the person's current sign-in account. */
export interface RequesterLogin { accountForSubject?(subject: string): Promise<{ user: AuthUser } | undefined> }

/**
 * The active Moyai user a tracker says wrote a request, matched by work email.
 * Both sides must have verified the address: the tracker makes people prove it to
 * sign in, and Moyai only counts emails its identity provider or an admin vouched
 * for. No match, or more than one, returns undefined.
 *
 * Returns the ID the task runtime starts work with. SSO and LiteLLM directory rows
 * are keyed by the person's stable subject, while their gateway credentials live
 * under the team-scoped sign-in ID, so the match resolves to the current sign-in;
 * someone without an active sign-in has no access to lend and matches nobody.
 */
export async function findRequester(config: Pick<AppConfig, "authMode" | "litellmApiUrl">, store: Store, login: RequesterLogin | undefined, email: string | undefined): Promise<Requester | undefined> {
  const wanted = email?.trim().toLowerCase()
  if (!wanted || !usesDirectory(config as AppConfig)) return undefined
  const matches = (await store.listUsers()).filter(user => !user.disabled && user.emailVerified && user.email.trim().toLowerCase() === wanted)
  if (matches.length !== 1) return undefined
  const match = matches[0]!
  // Password accounts sign in by their row ID, and without a single-sign-on login
  // (proxy mode) the row ID is the sign-in ID too.
  if (match.passwordHash || !login?.accountForSubject) return { userId: match.id, teamId: match.teamId }
  // A lookup failure propagates so the tracker retries the event: swallowing it
  // would silently run a matched person's request as the bot instead.
  const account = await login.accountForSubject(match.id)
  return account && account.user.subject === match.id
    ? { userId: account.user.id, teamId: account.user.teamId }
    : undefined
}
