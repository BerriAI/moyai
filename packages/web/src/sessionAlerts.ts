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

/** A large list on a slow phone link can take most of this long. Past it the request is taken for dead. */
export const LIST_REQUEST_WAIT_MS = 30_000

/**
 * Resolves once the newest whole-list request has settled, following a newer one that goes out meanwhile,
 * and after `waitMs` at the latest: a request on a dead connection may never answer.
 */
export function listRequestSettled(out: { current: Promise<unknown> }, waitMs = LIST_REQUEST_WAIT_MS) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(resolve, waitMs)
    const follow = (seen: Promise<unknown>) => {
      void seen.catch(() => {}).then(() => {
        if (out.current !== seen) return follow(out.current)
        clearTimeout(timer)
        resolve()
      })
    }
    follow(out.current)
  })
}

/**
 * Whether the list is still behind `required` once the newest whole-list request has settled. A refresh
 * that was overtaken asks this before it retries: retrying while the newer request is still out would
 * discard that request's answer and download the list once more. A newer request that never answers is
 * waited for `waitMs` at most, so it cannot keep the retry from happening.
 */
export async function sessionListBehind(
  required: number,
  list: { applied: { current: number }; out: { current: Promise<unknown> } },
  waitMs = LIST_REQUEST_WAIT_MS,
) {
  if (list.applied.current < required) await listRequestSettled(list.out, waitMs)
  return list.applied.current < required
}

/** Past this many changed rows one whole-list request is cheaper than naming them. */
const MAX_ROWS = 20

/**
 * Replaces the named rows of the list with fresh ones. Rows merge into the list the client holds, so a
 * whole-list request that is still out lands first. Resolves false when the whole list is needed instead:
 * the last whole-list request failed, the list does not hold a named row, an older server sent the whole
 * list, a row is gone, or a whole-list request that started meanwhile may land later with older rows.
 */
export async function refreshSessionRows<T extends { id: string }>(
  listRows: (ids: string[]) => Promise<{ sessions: T[]; partial?: boolean }>,
  ids: string[],
  list: {
    /** Counts whole-list requests issued, and the one last applied. */
    issued: { current: number }
    applied: { current: number }
    /** Settles when the newest whole-list request has. */
    out: { current: Promise<unknown> }
    has: (id: string) => boolean
  },
  accept: () => boolean,
  replaceRows: (rows: Map<string, T>, also: { added: string[]; removed: string[] }) => void,
  /** Sessions the stream said are new, which are fetched like changed rows, and ones it said are gone. */
  also: { added: string[]; removed: string[] } = { added: [], removed: [] },
) {
  for (let out: Promise<unknown> | undefined; out !== list.out.current;) {
    out = list.out.current
    await out.catch(() => {})
  }
  if (!accept()) return true
  const wanted = [...ids, ...also.added]
  if (wanted.length + also.removed.length > MAX_ROWS || list.issued.current !== list.applied.current || !ids.every(list.has)) return false
  const generation = list.issued.current
  // A session that only went away needs no request: the row is dropped from the list the page holds.
  const { sessions, partial } = wanted.length ? await listRows(wanted) : { sessions: [], partial: true }
  if (!accept()) return true
  if (!partial || generation !== list.issued.current) return false
  const rows = new Map(sessions.map(row => [row.id, row]))
  if (!wanted.every(id => rows.has(id))) return false
  replaceRows(rows, also)
  return true
}

/**
 * The rows the list stream speaks for: the person's own sessions. A session a teammate shared is listed too,
 * but its changes wake its owner's stream, so the viewer's stream cannot be relied on to report them.
 */
export function ownSessionIds(sessions: readonly { id: string; sharedBy?: string }[]): ReadonlySet<string> {
  return new Set(sessions.filter(session => !session.sharedBy).map(session => session.id))
}

/**
 * The list with fresh rows in place. Returns the same list when no row differs, so a refresh that
 * found nothing new does not draw the whole list again.
 */
export function replaceSessionRows<T extends { id: string; updatedAt?: string; sharedBy?: string }>(
  previous: T[], rows: ReadonlyMap<string, T>, also: { added: readonly string[]; removed: readonly string[] } = { added: [], removed: [] },
) {
  let changed = false
  const held = new Set<string>()
  const next: T[] = []
  for (const session of previous) {
    // The stream speaks for the person's own sessions, so a row a teammate shared is never dropped by it.
    if (also.removed.includes(session.id) && session.sharedBy === undefined) {
      changed = true
      continue
    }
    held.add(session.id)
    const row = rows.get(session.id)
    if (!row || sameData(row, session)) next.push(session)
    else {
      changed = true
      next.push(row)
    }
  }
  // A new session goes where the server lists it: among the person's own sessions, newest first, ahead of the
  // ones they joined. Any other row the list does not hold is left out, as before.
  for (const id of also.added) {
    const row = rows.get(id)
    if (!row || held.has(id)) continue
    held.add(id)
    changed = true
    const at = next.findIndex(session => session.sharedBy !== undefined || (session.updatedAt ?? "") < (row.updatedAt ?? ""))
    next.splice(at < 0 ? next.length : at, 0, row)
  }
  return changed ? next : previous
}

/**
 * Applies session list changes one request at a time. A change that arrives while a request is out folds
 * into the next one, so a burst on a slow link costs one request instead of one each. Named rows are
 * fetched alone when `refreshRows` can apply them; anything else loads the whole list.
 */
export function followSessionList(options: {
  refreshAll: () => Promise<unknown> | undefined
  /**
   * Resolves false when the rows could not be applied and the whole list is needed. `wanted` turns false
   * once the wait for these rows is over: from then on they must not be fetched or applied.
   */
  refreshRows: (ids: string[], wanted: () => boolean, also: { added: string[]; removed: string[] }) => Promise<boolean>
  /** How long one request may hold up the changes behind it. */
  waitMs?: number
}) {
  let all = false
  const rows = new Set<string>()
  // Sessions the stream said are new, and ones it said are gone. They fold into the next request like rows.
  const added = new Set<string>()
  const removed = new Set<string>()
  let waiting: Array<() => void> = []
  let busy = false
  // A request on a dead connection may never answer. The changes behind it go ahead without it: the rows
  // it was for are no longer wanted, so they cannot land later over newer ones, and a late whole list
  // applies only while no newer one has been asked for.
  const within = <T>(start: (wanted: () => boolean) => Promise<T>, late: T) => new Promise<T>(resolve => {
    let wanted = true
    const settle = (value: T) => {
      wanted = false
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => settle(late), options.waitMs ?? LIST_REQUEST_WAIT_MS)
    start(() => wanted).then(settle, () => settle(late))
  })
  const drain = async () => {
    try {
      while (all || rows.size || added.size || removed.size) {
        const ids = all ? null : [...rows]
        const also = { added: [...added], removed: [...removed] }
        const carried = waiting
        all = false
        rows.clear()
        added.clear()
        removed.clear()
        waiting = []
        const applied = ids !== null && await within(wanted => options.refreshRows(ids, wanted, also), false)
        if (!applied) await within(() => Promise.resolve(options.refreshAll()), undefined)
        for (const done of carried) done()
      }
    } finally {
      busy = false
    }
  }
  /**
   * Resolves once the request that carries this change has been applied. It does not wait for changes
   * that arrive later, so a caller is never held up by a list that keeps changing.
   */
  return (ids: readonly string[] | null, also?: { added: readonly string[]; removed: readonly string[] }): Promise<void> => {
    if (ids) {
      // A new session that changes again before it is fetched is still new, and one that is gone needs no row.
      for (const id of ids) if (!added.has(id)) rows.add(id)
      for (const id of also?.added ?? []) {
        removed.delete(id)
        added.add(id)
      }
      for (const id of also?.removed ?? []) {
        rows.delete(id)
        added.delete(id)
        removed.add(id)
      }
    } else all = true
    const done = new Promise<void>(resolve => { waiting.push(resolve) })
    if (!busy) {
      busy = true
      void drain()
    }
    return done
  }
}
