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
export function HomeActivity({ sessions, onOpen, onOpenMenu }: {
  sessions: Session[]; onOpen(id: string): void; onOpenMenu(group: string): void
}) {
  const last = (session: Session) => new Date(session.lastUserMessage?.at ?? session.createdAt)
  // Home stays mounted behind Settings and Customizations, where every letter typed in a search box draws the app
  // again. Building a row for every session is most of that work, so it is redone only when the list changes.
  const { personal, rows } = React.useMemo(() => {
    const personal = personalSessions(sessions)
    return { personal, rows: historyRows(personal, noSlack) }
  }, [sessions])
  const asking = personal.filter(needsYou).sort((a, b) => last(b).getTime() - last(a).getTime())
  const working = workingFamilies(rows).length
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
