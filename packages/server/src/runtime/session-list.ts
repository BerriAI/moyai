import type { Session, SessionFolder } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { LIVE_GOAL_STATES } from "./goals.js"

/** What a viewer's own sessions do not say about their list. `shared` changes when a session they joined does. */
export interface SessionListDetails {
  folders: SessionFolder[]
  shared: string
}

/** The live goals and joined sessions behind a person's list. `shared` names what the list says about the
    sessions they joined, which are not in their own. `sessions` is their `participatedSessions`, for a caller
    that has already read them. */
export async function joinedSessionsState(store: Store, userId: string, limit: number, sessions?: Session[]) {
  sessions ??= await store.participatedSessions(userId, limit)
  const joinedIds = new Set(sessions.map(session => session.id))
  const goals = (await store.listGoals(LIVE_GOAL_STATES))
    .filter(goal => goal.userId === userId || joinedIds.has(goal.sessionId))
    .map(goal => [goal.sessionId, goal.updatedAt])
  // A pull request that merges or closes changes what the row says without touching the session's `updatedAt`.
  const joined = sessions.map(({ id, title, status, pinned, updatedAt, pullRequests }) => [id, title, status, pinned, updatedAt, pullRequests])
  return { goals, joined, shared: JSON.stringify([joined, goals.filter(([sessionId]) => joinedIds.has(sessionId))]) }
}
