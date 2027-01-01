import { sameData } from "./sameData"

export const RECENT_SESSIONS_ERROR = "Couldn’t update recent sessions."

export function sessionAlertMessage(sessionError: string, recentSessionsError: string) {
  return sessionError || recentSessionsError
}

function isCurrentRecentSessionsRequest(
  generation: number,
  recentSessionsGeneration: { current: number },
  accept: () => boolean,
) {
  return accept() && generation === recentSessionsGeneration.current
}

/** Slack had not answered about the pending sessions when this list was sent. Keep their rows until it does. */
export function keepPendingSessions<T extends { id: string }>(previous: T[], next: T[], pending: string[]) {
  return pending.length ? [...next, ...previous.filter(session => pending.includes(session.id))] : next
}

/** The next list, with every item that did not change kept as the object the page already holds, and the previous
    list itself when nothing changed. Each update sends the whole list again and most of it is the same, so what
    the page works out per session, or per list, is only redone for what changed. */
export function keepUnchanged<T extends { id: string }>(previous: T[], next: T[]): T[] {
  const held = new Map(previous.map(item => [item.id, item]))
  let same = previous.length === next.length
  const kept = next.map((item, index) => {
    const old = held.get(item.id)
    const keep = old !== undefined && sameData(old, item) ? old : item
    if (keep !== previous[index]) same = false
    return keep
  })
  return same ? previous : kept
}

export async function refreshRecentSessions<T, F = never>(
  listSessions: () => Promise<{ sessions: T; folders?: F[]; sharedPending?: string[] }>,
  recentSessionsGeneration: { current: number },
  accept: () => boolean,
  setSessions: (sessions: T, folders: F[], sharedPending: string[]) => void,
  setRecentSessionsError: (message: string) => void,
) {
  const generation = ++recentSessionsGeneration.current
  try {
    const { sessions, folders, sharedPending } = await listSessions()
    if (!isCurrentRecentSessionsRequest(generation, recentSessionsGeneration, accept)) return
    setSessions(sessions, folders ?? [], sharedPending ?? [])
    setRecentSessionsError("")
  } catch (error) {
    if (isCurrentRecentSessionsRequest(generation, recentSessionsGeneration, accept)) {
      setRecentSessionsError(RECENT_SESSIONS_ERROR)
    }
    throw error
  }
}

export async function refreshSessionDetailAndList(
  sessionRefreshRef: { current: number },
  cancelled: () => boolean,
  refreshDetail: (revision: number, accept: () => boolean) => Promise<void>,
  refreshList: () => Promise<void>,
) {
  const revision = ++sessionRefreshRef.current
  const acceptDetail = () => !cancelled() && revision === sessionRefreshRef.current
  await Promise.all([
    refreshDetail(revision, acceptDetail),
    refreshList(),
  ])
}

/** One message from the session list stream. `sessions` holds the person's own sessions that changed since the
    message before and `removed` the ones that are gone. `stamp` names the list the server holds after it.
    `refetch` means the message cannot say everything that changed: the list is read again unless the page
    already holds the list named by `stamp`. A server from before changes were sent has no `removed`. */
export interface SessionListFrame<T, F = never> {
  sessions: T[]
  removed?: string[]
  folders?: F[]
  stamp?: string
  refetch?: boolean
}

/** Puts changed sessions into the list and takes removed ones out. The person's own sessions stay newest first,
    as the server lists them, ahead of the sessions they joined. */
export function applySessionChanges<T extends { id: string; updatedAt: string; sharedBy?: string }>(
  previous: T[], changed: T[], removed: string[],
) {
  if (!changed.length && !removed.length) return previous
  const replaced = new Set([...removed, ...changed.map(session => session.id)])
  const kept = previous.filter(session => !replaced.has(session.id))
  const joined = kept.findIndex(session => session.sharedBy !== undefined)
  const own = joined < 0 ? kept : kept.slice(0, joined)
  const incoming = [...changed].sort((a, b) => a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0)
  const next: T[] = []
  let at = 0
  for (const session of own) {
    while (at < incoming.length && incoming[at].updatedAt >= session.updatedAt) next.push(incoming[at++])
    next.push(session)
  }
  next.push(...incoming.slice(at))
  return joined < 0 ? next : [...next, ...kept.slice(joined)]
}

/** Puts the changes of several stream messages into the list, oldest first. */
export function applySessionFrames<T extends { id: string; updatedAt: string; sharedBy?: string }, F>(previous: T[], frames: SessionListFrame<T, F>[]) {
  return frames.reduce((sessions, frame) => applySessionChanges(sessions, frame.sessions, frame.removed ?? []), previous)
}

// An agent changes its session several times within a few milliseconds. The list is redrawn once for all of them.
const LIST_BURST_MS = 100
// However slow the list is to draw, it never falls further behind than this.
const LIST_REST_LIMIT_MS = 15_000

/** How long stream changes gather before the list is redrawn. A list that was slow to draw, as a very large one
    is on a phone, rests for twice as long before it is drawn again, so touches and typing get through in between
    and drawing the list takes at most a third of the page's time. */
export function listRedrawDelay(lastTookMs: number, sinceLastMs: number) {
  return Math.max(LIST_BURST_MS, Math.min(2 * lastTookMs, LIST_REST_LIMIT_MS) - sinceLastMs)
}

// The server pings every 15 seconds. Three missed pings mean the connection died without an error.
const STREAM_QUIET_MS = 45_000
// A request for the list that has not answered by now may never answer, so it is not waited for.
const LIST_REQUEST_WAIT_MS = 10_000

/** Decides when the page has to read the whole session list. While the stream is being followed, its messages
    keep the person's own sessions current. `read` is called when the list must be read. */
export function sessionListSync<T extends { id: string; updatedAt: string; sharedBy?: string }, F = never>(
  read: () => void, now: () => number = Date.now,
  later: (run: () => void, ms: number) => void = (run, ms) => { setTimeout(run, ms) },
) {
  // The list the page holds, as the server names it. Unknown once a change lands on a list that was not being followed.
  let stamp: string | undefined
  let open = false
  let following = false
  let heard = -Infinity
  // Counts messages that asked for the list, so a request knows whether it began before or after the latest one.
  let asked = 0
  let wanted: string | undefined
  // The requests in flight that may still answer, with when each began.
  const requests = new Set<{ at: number; given?: true }>()
  // A request that began a while ago may never answer. It is given up on, so that nothing waits for it or is kept for it.
  const awaited = () => {
    for (const request of requests) {
      if (now() - request.at <= LIST_REQUEST_WAIT_MS) continue
      requests.delete(request)
      request.given = true
    }
    if (!requests.size) {
      arrived = []
      askedAt = 0
    }
    return requests.size > 0
  }
  // Messages that arrived while a request was in flight. Its response may predate them.
  let arrived: SessionListFrame<T, F>[] = []
  // Where in `arrived` the messages after the latest one that asked for the list begin.
  let askedAt = 0
  // The list held came without a stamp: the server could not check the joined sessions, and only a request asks again.
  let unnamed = false
  let checking = false
  // Reads the list unless a recent request may still bring it. That request may never answer, so it is looked at again.
  const readUnlessAwaited = () => {
    if (!awaited()) return read()
    if (checking) return
    checking = true
    later(() => {
      checking = false
      if (open && !following) readUnlessAwaited()
    }, LIST_REQUEST_WAIT_MS)
  }
  // Changes not yet put into the list. A session changes several times within a moment, and the list is redrawn once for all of them.
  let pending: SessionListFrame<T, F>[] = []
  return {
    /** Whether the stream is keeping the list current, so reading it again would change nothing. */
    following: () => following && now() - heard < STREAM_QUIET_MS,
    /** A ping says the connection is alive. */
    heard() { heard = now() },
    /** The stream dropped. Its next connection starts by naming the list it holds. */
    lost() {
      open = false
      following = false
      unnamed = false
    },
    /** A message arrived. Returns whether changes are waiting to be put into the list with `take`. */
    receive(frame: SessionListFrame<T, F>) {
      heard = now()
      open = true
      const changes = Array.isArray(frame.removed)
      if (changes && awaited()) arrived.push(frame)
      if (changes && !frame.refetch && !unnamed) {
        stamp = following ? frame.stamp : undefined
      } else if (changes && frame.refetch && frame.stamp !== undefined && frame.stamp === stamp && !awaited()) {
        following = true
      } else {
        following = false
        asked++
        askedAt = arrived.length
        wanted = changes && frame.refetch ? frame.stamp : undefined
        // A request already in flight may bring the list this message names, so it is not read twice.
        readUnlessAwaited()
      }
      if (changes && (frame.sessions.length || frame.removed?.length || frame.folders)) pending.push(frame)
      return pending.length > 0
    },
    /** Whether changes are waiting to be put into the list. */
    waiting: () => pending.length > 0,
    /** Hands over the waiting changes, oldest first. */
    take() {
      const frames = pending
      pending = []
      return frames
    },
    /** Starts a request for the whole list. `apply` gives back the response brought up to date with the messages
        that arrived since, and `done` must follow whether or not the response was used. */
    request() {
      awaited()
      const began = asked
      const from = arrived.length
      const request: { at: number; given?: true } = { at: now() }
      requests.add(request)
      let stale = false
      return {
        apply(sessions: T[], folders: F[], responseStamp?: string) {
          pending = []
          // An answer that comes after it was given up on: the changes since were not kept for it, so the list is
          // shown as it came and read again.
          if (request.given) {
            stamp = undefined
            following = false
            stale = true
            return { sessions, folders }
          }
          stamp = responseStamp
          unnamed = open && responseStamp === undefined
          // The response replaces the list, and the messages it may predate are put back below.
          // A response that is the very list a message named already holds everything up to that message. What
          // arrived before it may be older than the response, from a connection since dropped, and is left out.
          const named = began !== asked && responseStamp !== undefined && responseStamp === wanted
          const since = arrived.slice(named ? Math.max(from, askedAt) : from)
          sessions = applySessionFrames(sessions, since)
          for (const frame of since) {
            if (frame.folders) folders = frame.folders
            if (!frame.refetch) stamp = frame.stamp
          }
          // Read after the latest message that asked for it, or the very list that message named. A response without
          // a stamp is from a server that sends none, or one that could not check the joined sessions: it is not followed.
          following = open && responseStamp !== undefined && (began === asked || responseStamp === wanted)
          return { sessions, folders }
        },
        done() {
          if (!requests.delete(request) && !stale) return
          stale = false
          if (open && !following && (began !== asked || request.given)) readUnlessAwaited()
        },
      }
    },
  }
}
