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

/** Hashes each session and names the list by its content: the same sessions, folders and joined sessions give
    the same stamp in any order. */
function hashList(sessions: Session[], folders: string, shared: string) {
  const hashes = new Map<string, string>()
  const all = Buffer.alloc(32)
  for (const session of sessions) {
    const hash = createHash("sha256").update(JSON.stringify(session)).digest()
    for (let i = 0; i < 32; i++) all[i] ^= hash[i]
    hashes.set(session.id, hash.toString("base64"))
  }
  return { hashes, stamp: createHash("sha256").update(all).update(folders).update("\n").update(shared).digest("base64") }
}

/** The stamp of a whole list response, so a viewer can tell it is the list their stream starts from. */
export function sessionListStamp(sessions: Session[], details: SessionListDetails) {
  return hashList(sessions, JSON.stringify(details.folders), details.shared).stamp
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
    const { hashes: next, stamp } = hashList(sessions, folders, details.shared)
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
