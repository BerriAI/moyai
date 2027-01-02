export async function runStartupFetches(
  modelBranch: Promise<unknown>,
  sessionBranch: Promise<unknown>,
  onModelError: (err: Error) => void,
  onSessionError: (err: Error) => void,
): Promise<void> {
  await Promise.all([
    modelBranch.catch(onModelError),
    sessionBranch.catch(onSessionError),
  ])
}

/** How long a refresh waits for the first session list. A list that stalls must not hold every later refresh. */
export const STARTUP_LIST_WAIT_MS = 10_000

/**
 * The session stream sends a frame as soon as it opens, often while the first list is still downloading.
 * Refreshing at once would discard that answer and download the list a second time alongside it, so a refresh
 * asked for during the first load runs once, after it or when the wait is over.
 */
export function afterStartupList(
  startupList: Promise<unknown>,
  refresh: () => void,
  waitOver: Promise<unknown> = new Promise(resolve => setTimeout(resolve, STARTUP_LIST_WAIT_MS)),
): () => void {
  let loading = true
  let asked = false
  const loaded = () => {
    if (!loading) return
    loading = false
    if (asked) refresh()
  }
  void startupList.catch(() => {}).then(loaded)
  void waitOver.then(loaded)
  return () => {
    if (loading) asked = true
    else refresh()
  }
}

/** How long the session list waits for the session a link opened. A session that stalls must not hold the list for good. */
export const OPEN_SESSION_WAIT_MS = 30_000

/**
 * A link to a session is waiting for that session, and on a phone the menu that shows the session list starts
 * closed. The list is large and shares the connection, so it would slow the one answer the reader is waiting
 * for. It is held until the session has arrived or failed, the list comes into view, or the wait is over.
 */
export function holdSessionList(
  hold: boolean,
  waitMs = OPEN_SESSION_WAIT_MS,
): { released: Promise<void>; release: () => boolean; holding: () => boolean } {
  let open!: () => void
  let held = true
  let timer: ReturnType<typeof setTimeout> | undefined
  const released = new Promise<void>(resolve => { open = resolve })
  /** Whether this call is the one that let the list go, so its caller need not ask for the list as well. */
  const release = () => {
    if (!held) return false
    held = false
    clearTimeout(timer)
    open()
    return true
  }
  // Only a held list starts the wait, and letting it go ends the wait.
  if (hold) timer = setTimeout(release, waitMs)
  else release()
  // While this is true the list is about to be asked for, so nothing else needs to ask.
  return { released, release, holding: () => held }
}
