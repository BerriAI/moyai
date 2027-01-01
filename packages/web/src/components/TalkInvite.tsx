import React from "react"
import { AudioLines, X } from "lucide-react"
import type { Speech } from "./Speech"
import type { Talk } from "./Talk"
import "./talk-invite.css"

const hiddenKey = "moyai-talk-invite-hidden"
// Kept for the visit and for the person who closed it, so a reload does not undo it and whoever signs in next in this
// tab is still invited. Whether Talk was ever used is the server's to say.
const closed = new Set<string>()
const keyFor = (accountId: string) => accountId ? `${hiddenKey}:${accountId}` : hiddenKey
const readHidden = (accountId: string) => {
  try { return closed.has(accountId) || sessionStorage.getItem(keyFor(accountId)) === "1" } catch { return closed.has(accountId) }
}

/**
 * Tells someone who has never started a call that they can talk to Moyai, at the top of Home. It is offered only
 * where Talk works and only until their first call starts. After that the server never offers it to them again.
 */
export function useTalkInvite(talk: Talk | undefined, speech: Speech, accountId = "") {
  const [closes, setCloses] = React.useState(0)
  const hidden = React.useMemo(() => readHidden(accountId), [accountId, closes])
  const hide = React.useCallback(() => {
    closed.add(accountId)
    setCloses(count => count + 1)
    try { sessionStorage.setItem(keyFor(accountId), "1") } catch { /* It stays closed until the page is reloaded. */ }
  }, [accountId])
  // A call that connected, from anywhere, means they have found Talk. One that failed to start brings the invitation back.
  const on = talk?.on
  // A call shows as live from the tap, so it is the open line that says it connected.
  const live = Boolean(on) && talk?.up === true
  React.useEffect(() => {
    if (live) hide()
  }, [live, hide])
  if (!talk || on || hidden || speech.talk !== true || speech.talkUsed !== false) return null
  return <TalkInvite onStart={talk.start} onClose={hide} />
}

function TalkInvite({ onStart, onClose }: { onStart: () => void; onClose: () => void }) {
  // The invitation leaves the page on either press, so the keyboard moves to the Talk button it was about.
  const leave = (then: () => void, starts = false) => (event: React.MouseEvent<HTMLButtonElement>) => {
    const home = event.currentTarget.closest(".home")
    const top = home?.querySelector<HTMLElement>(":scope > .talk-button")
    // On a phone Talk sits in the composer. Starting a call swaps that button for the call's own controls,
    // so the keyboard waits for them instead of landing on a button that is about to go.
    if (top || !starts) (top ?? home?.querySelector<HTMLElement>(".composer-talk"))?.focus()
    else requestAnimationFrame(() => home?.querySelector<HTMLElement>(":scope > .talk-button, .talk-end")?.focus())
    then()
  }
  return (
    <aside className="talk-invite" aria-label="Try talking to Moyai">
      <AudioLines size={16} aria-hidden="true" />
      {/* The second sentence is the first thing to go when the pill runs out of room. */}
      <p>Talk to Moyai out loud<span>. Say what you need and it gets to work.</span></p>
      <button type="button" className="talk-invite-start" onClick={leave(onStart, true)}>Start talking</button>
      <button type="button" className="talk-invite-close" aria-label="Hide for now" title="Hide for now" onClick={leave(onClose)}><X size={14} aria-hidden="true" /></button>
    </aside>
  )
}
