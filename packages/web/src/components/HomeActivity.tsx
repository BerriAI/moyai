import { ChevronRight } from "lucide-react"
import type { Session } from "@moyai/shared"
import { needsYou, rowState, shortTime } from "./SessionHistory"

const SHOWN = 2

/** What needs the user and what is running, above the composer on a phone, where the session list is behind the menu. */
export function HomeActivity({ sessions, onOpen, onOpenMenu }: {
  sessions: Session[]; onOpen(id: string): void; onOpenMenu(group: string): void
}) {
  const last = (session: Session) => new Date(session.lastUserMessage?.at ?? session.createdAt)
  const asking = sessions.filter(needsYou).sort((a, b) => last(b).getTime() - last(a).getTime())
  const working = sessions.filter(session => !session.parentSessionId && !needsYou(session)
    && (session.status === "waiting_approval" || rowState(session, last(session)).tone === "working")).length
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
