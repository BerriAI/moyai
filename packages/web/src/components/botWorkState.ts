import type { Session } from "@moyai/shared"
import { needsYou, sessionBotId } from "./SessionHistory"

/** One line about a bot: whether it, or anything it started, is waiting for you or working. */
export function botState(botId: string, sessions: Session[]) {
  const own = sessions.filter(session => !session.sharedBy && sessionBotId(session, sessions) === botId)
  if (own.some(session => session.status === "waiting_approval" || needsYou(session))) return "Needs you"
  if (own.some(session => ["running", "allocating"].includes(session.status))) return "Working"
}
