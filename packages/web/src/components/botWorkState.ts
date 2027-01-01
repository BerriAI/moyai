import type { Session } from "@moyai/shared"
import { needsYou, sessionBotIds } from "./SessionHistory"

/** One line about a bot: whether it, or anything it started, is waiting for you or working.
    A caller asking about several bots passes the list's `sessionBotIds`, so they are worked out once. */
export function botState(botId: string, sessions: Session[], bots = sessionBotIds(sessions)) {
  const own = sessions.filter(session => !session.sharedBy && bots.get(session) === botId)
  if (own.some(waiting)) return "Needs you"
  if (own.some(session => ["running", "allocating"].includes(session.status))) return "Working"
}

const waiting = (session: Session) => session.status === "waiting_approval" || needsYou(session)

/** Whether any bot is waiting for you, which marks the Bots destination. One pass, however many bots there are. */
export function anyBotNeedsYou(sessions: Session[]) {
  const bots = sessionBotIds(sessions)
  return sessions.some(session => !session.sharedBy && bots.has(session) && waiting(session))
}
