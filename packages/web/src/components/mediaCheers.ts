import type { MediaCheer, MediaCheers, Session } from "@moyai/shared"

/** What this page heard about a file's cheers since the session was last read, and the event it heard it in. */
export type HeardCheers = Record<string, { seq: number; cheers: MediaCheer[] }>

/** Keeps the newest word on a file. Events can be replayed, and an answer to a request can land after a later event. */
export function heardCheer(heard: HeardCheers, name: string, seq: number, cheers: MediaCheer[]): HeardCheers {
  const known = heard[name]
  return known && known.seq >= seq ? heard : { ...heard, [name]: { seq, cheers } }
}

/**
 * The cheers to draw. What the session was read with stands until this page hears something newer than that read.
 * Undefined means this session has no cheering at all, so nothing about it is drawn.
 */
export function shownCheers(session: Pick<Session, "cheers" | "latestEventSeq">, heard: HeardCheers): MediaCheers | undefined {
  const newer = Object.entries(heard).filter(([, { seq }]) => seq > session.latestEventSeq)
  if (!session.cheers && !newer.length) return undefined
  const shown: MediaCheers = { ...session.cheers }
  for (const [name, { cheers }] of newer) {
    if (cheers.length) shown[name] = cheers
    else delete shown[name]
  }
  return shown
}

/** How many people a line names before it counts the rest. */
export const NAMED_CHEERS = 3

// An account without a name is known by its email, and is called by the part before the @.
const first = (name: string) => name.trim().split(/\s+/)[0].replace(/(?<=.)@.*$/, "") || "A teammate"

/** The line under a cheered file: the first people by first name, the reader as "You", and a count of the rest. */
export function cheerLine(cheers: MediaCheer[], reader?: string) {
  const named = cheers.slice(0, NAMED_CHEERS)
  const more = cheers.length - named.length
  const call = (cheer: MediaCheer, short: boolean) => cheer.userId === reader ? "You" : short ? first(cheer.name) : cheer.name.trim() || "A teammate"
  const full = cheers.map(cheer => call(cheer, false))
  const names = `${named.map(cheer => call(cheer, true)).join(", ")}${more > 0 ? ` +${more}` : ""}`
  return {
    named,
    names,
    text: `${names} cheered`,
    // Everyone, by the whole name, for a screen reader and for the hint a pointer gets.
    everyone: `${full.length > 1 ? `${full.slice(0, -1).join(", ")} and ${full.at(-1)}` : full[0]} cheered`,
  }
}
