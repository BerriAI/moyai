import { createHash } from "node:crypto"
import type { Session, SessionFolder } from "@moyai/shared"
import type { SessionListDetails } from "../runtime/session-list.js"

/** One message on the session list stream. `sessions` holds only the viewer's sessions that changed since the
    message before, and `removed` the ones that are gone. `stamp` names the list after it. `refetch` asks a viewer
    who does not already hold the list named by `stamp` to request the whole list. */
export interface SessionListFrame {
  sessions: Session[]
  removed: string[]
  folders?: SessionFolder[]
  stamp?: string
  refetch?: true
}

// A stamp names a list by its content: the viewer's own sessions as the list writes them out, then the folders
// and what the list says about the sessions they joined.
const stamped = (own: ReturnType<typeof createHash>, folders: string, shared: string) =>
  own.update("\n").update(folders).update("\n").update(shared).digest("base64")

/** The bytes of a whole list response. `stamp` names the viewer's own sessions as their stream does, so a page that
    just read the list can tell it is the one its stream starts from. Their sessions are written out once, for the
    response and for the stamp: a list can hold thousands. Without `shared` the response carries no stamp. */
export function sessionListBody(
  list: { folders: SessionFolder[]; sessions: Session[]; sharedPending?: string[] }, viewerId: string, shared: string | undefined,
) {
  // The viewer's own sessions lead the list. A list in any other order goes out whole and unnamed.
  const joinedFrom = list.sessions.findIndex(session => session.userId !== viewerId)
  const ownCount = joinedFrom < 0 ? list.sessions.length : joinedFrom
  if (shared === undefined || list.sessions.slice(ownCount).some(session => session.userId === viewerId)) return Buffer.from(JSON.stringify(list))
  const folders = JSON.stringify(list.folders)
  const own = Buffer.from(JSON.stringify(ownCount === list.sessions.length ? list.sessions : list.sessions.slice(0, ownCount)))
  const joined = ownCount === list.sessions.length ? undefined : Buffer.from(JSON.stringify(list.sessions.slice(ownCount)))
  const stamp = stamped(createHash("sha256").update(own), folders, shared)
  return Buffer.concat([
    Buffer.from(`{"folders":${folders},"sessions":`),
    // Two arrays written out apart become one: "[a,b" then "," then "c]".
    ...(!joined ? [own] : ownCount ? [own.subarray(0, -1), Buffer.from(","), joined.subarray(1)] : [joined]),
    Buffer.from(`,"stamp":${JSON.stringify(stamp)}${list.sharedPending ? `,"sharedPending":${JSON.stringify(list.sharedPending)}` : ""}}`),
  ])
}

/** Follows what one connection has been sent, so each message carries what changed and not the whole list.
    An account's list can hold thousands of sessions, and one of them changes many times a minute while agents work. */
export function sessionListChanges() {
  // A hash for each session last sent: the list itself can be megabytes, and every open tab keeps one of these.
  let sent: Map<string, string> | undefined
  let sentFolders = ""
  let sentShared = ""
  return (sessions: Session[], details: SessionListDetails): SessionListFrame | null => {
    const folders = JSON.stringify(details.folders)
    const next = new Map<string, string>()
    // Fed the same bytes a list response writes for these sessions, so both name the list alike.
    const list = createHash("sha256").update("[")
    for (const session of sessions) {
      const text = JSON.stringify(session)
      list.update(next.size ? "," : "").update(text)
      next.set(session.id, createHash("sha256").update(text).digest("base64"))
    }
    const stamp = stamped(list.update("]"), folders, details.shared)
    const changed = sessions.filter(session => sent?.get(session.id) !== next.get(session.id))
    const removed = sent ? [...sent.keys()].filter(id => !next.has(id)) : []
    const first = !sent
    const foldersChanged = folders !== sentFolders
    // Sessions the viewer joined are not in this list. Their request checks access before listing them.
    const sharedChanged = details.shared !== sentShared
    sent = next
    sentFolders = folders
    sentShared = details.shared
    // The viewer's list may predate this connection, so nothing can be said about what changed since.
    if (first) return { sessions: [], removed: [], stamp, refetch: true }
    if (!changed.length && !removed.length && !foldersChanged && !sharedChanged) return null
    return { sessions: changed, removed, ...(foldersChanged && { folders: details.folders }), stamp, ...(sharedChanged && { refetch: true as const }) }
  }
}
