import React from "react"
import { ChevronRight } from "lucide-react"
import type { Session } from "@moyai/shared"
import { historyRows, needsYou, personalSessions, shortTime, workingFamilies } from "./SessionHistory"

const SHOWN = 2
const noSlack: ReadonlySet<string> = new Set()

/**
 * What needs the user and what is running, above the composer on a phone, where the session list is behind the menu.
 * Takes every session and leaves out the ones that belong to a bot.
 */
export function HomeActivity({ sessions, slack = noSlack, onOpen, onOpenMenu }: {
  sessions: Session[]; onOpen(id: string): void; onOpenMenu(group: string): void
  /** The sessions that came from Slack, as the menu knows them, so both read the same rows. */
  slack?: ReadonlySet<string>
}) {
  const last = (session: Session) => new Date(session.lastUserMessage?.at ?? session.createdAt)
  // Home stays mounted behind Settings and Customizations, where every letter typed in a search box draws the app
  // again, and it draws again for every key typed in its own message box. Building a row for every session and
  // grouping them into families is most of that work, so both answers are worked out only when the list changes.
  // Neither depends on the time.
  const { asking, working } = React.useMemo(() => {
    const personal = personalSessions(sessions)
    return {
      asking: personal.filter(needsYou).sort((a, b) => last(b).getTime() - last(a).getTime()),
      working: workingFamilies(historyRows(personal, slack)).length,
    }
  }, [sessions, slack])
  if (!asking.length && !working) return null
  return <section className="home-activity" aria-label="Your sessions">
    {asking.length > 0 && <h2>Needs you</h2>}
    {asking.slice(0, SHOWN).map(session => <button key={session.id} className="home-ask" onClick={() => onOpen(session.id)}>
      <span><strong>{session.needsYou}</strong><time dateTime={last(session).toISOString()}>{shortTime(last(session))}</time></span>
      <small>{session.title}</small>
    </button>)}
    {asking.length > SHOWN && <button className="home-more" onClick={() => onOpenMenu("Needs you")}>See all {asking.length}<ChevronRight size={16} aria-hidden /></button>}
    {working > 0 && <button className="home-more" data-tone="working" onClick={() => onOpenMenu("Working")}>{working} working<ChevronRight size={16} aria-hidden /></button>}
  </section>
}
