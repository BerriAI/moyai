/**
 * Requests that the script at the top of `index.html` started while this one was still downloading. Each answer is handed
 * out once, and only when it succeeded and is recent. Anything else is asked again, so a signed-out or expired
 * visit goes through the same live responses as a page that asked late.
 */
interface BootRequest { at: number; response: Promise<Response> }

declare global {
  interface Window { moyaiBoot?: { requests: Record<string, BootRequest | undefined> } }
}

/** Long enough for a slow download of the app's script, short enough that a stale list is never shown as new. */
export const BOOT_REQUEST_MAX_AGE_MS = 30_000

/**
 * An answer nobody will read is cancelled, so its download stops. Left alone, an unread body keeps its
 * connection until the browser collects it, and over HTTP/1.1 that is one of six.
 */
function discard(early: BootRequest): void {
  void early.response.then(response => response.body?.cancel(), () => {}).catch(() => {})
}

export function takeBootRequest(path: string, now = Date.now()): Promise<Response | undefined> | undefined {
  const requests = typeof window === "undefined" ? undefined : window.moyaiBoot?.requests
  const early = requests?.[path]
  if (!requests || !early) return undefined
  delete requests[path]
  if (now - early.at > BOOT_REQUEST_MAX_AGE_MS) {
    discard(early)
    return undefined
  }
  return early.response.then(response => {
    if (response.ok) return response
    discard(early)
    return undefined
  }, () => undefined)
}

/**
 * Whoever signs in next must not be handed an answer that was fetched for the previous visitor. The page's
 * script keeps writing to the object it made, so replacing it here also discards anything that script starts later.
 */
export function dropBootRequests(): void {
  if (typeof window === "undefined" || !window.moyaiBoot) return
  for (const early of Object.values(window.moyaiBoot.requests)) if (early) discard(early)
  window.moyaiBoot.requests = {}
}
