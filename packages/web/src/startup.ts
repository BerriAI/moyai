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
