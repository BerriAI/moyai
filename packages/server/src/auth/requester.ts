import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { usesDirectory } from "./auth.js"

export interface Requester { userId: string; teamId: string | null }

/**
 * The active Moyai user a tracker says wrote a request, matched by work email.
 * Both sides must have verified the address: the tracker makes people prove it to
 * sign in, and Moyai only counts emails its identity provider or an admin vouched
 * for. No match, or more than one, returns undefined.
 */
export async function findRequester(config: Pick<AppConfig, "authMode" | "litellmApiUrl">, store: Store, email: string | undefined): Promise<Requester | undefined> {
  const wanted = email?.trim().toLowerCase()
  if (!wanted || !usesDirectory(config as AppConfig)) return undefined
  const matches = (await store.listUsers()).filter(user => !user.disabled && user.emailVerified && user.email.trim().toLowerCase() === wanted)
  return matches.length === 1 ? { userId: matches[0]!.id, teamId: matches[0]!.teamId } : undefined
}
