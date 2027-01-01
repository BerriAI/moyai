// A running page can still request fingerprinted chunks from an older deploy.
// Reload once per URL and build to fetch fresh HTML without looping if that
// build still cannot load. A different build gets its own recovery attempt.
const RELOAD_STATE_KEY = "moyai:chunk-reload"
const RELOAD_WINDOW_MS = 60_000

const chunkErrorMessages = [
  "Failed to fetch dynamically imported module",
  "Importing a module script failed",
  "error loading dynamically imported module",
  // The build tool's own error for a chunk's stylesheet.
  "Unable to preload CSS",
]

export function isChunkLoadError(candidate: unknown): boolean {
  const message = candidate instanceof Error ? candidate.message
    : typeof candidate === "string" ? candidate : ""
  return chunkErrorMessages.some(pattern => message.includes(pattern))
}

export interface ChunkReloadDeps {
  storage: { getItem(key: string): string | null; setItem(key: string, value: string): void }
  reload: () => void
  now: () => number
  href: () => string
  build: string
}

type ReloadAttempt = { href: string; build: string; at: number }

function isReloadAttempt(value: unknown): value is ReloadAttempt {
  return typeof value === "object" && value !== null &&
    "href" in value && typeof value.href === "string" &&
    "build" in value && typeof value.build === "string" &&
    "at" in value && typeof value.at === "number"
}

/** Reloads once per URL and build within the recovery window. */
export function reloadOnceOnChunkError(deps: ChunkReloadDeps): boolean {
  const href = deps.href()
  const now = deps.now()
  const { build } = deps
  let recent: ReloadAttempt[] = []
  try {
    const previous: unknown = JSON.parse(deps.storage.getItem(RELOAD_STATE_KEY) ?? "null")
    if (Array.isArray(previous)) {
      recent = previous.filter(isReloadAttempt).filter(attempt => now - attempt.at < RELOAD_WINDOW_MS)
    }
  } catch { /* Invalid state is equivalent to no previous attempt. */ }
  if (recent.some(attempt => attempt.href === href && attempt.build === build)) return false
  try {
    deps.storage.setItem(RELOAD_STATE_KEY, JSON.stringify([...recent, { href, build, at: now }]))
  } catch {
    // Without storage the attempt can't be recorded, so reloading could loop forever.
    return false
  }
  deps.reload()
  return true
}

let chunksAhead = 0
const quietFailures = new WeakSet<object>()
const isQuietFailure = (error: unknown) => typeof error === "object" && error !== null && quietFailures.has(error)

/**
 * Fetches a chunk before anyone opens the page that needs it. A failure stays quiet: reloading for code
 * nobody asked for yet would throw away what the person is doing. Opening that page later asks again,
 * and a failure then recovers the usual way.
 */
export function preloadChunk(load: () => Promise<unknown>): void {
  chunksAhead++
  void Promise.resolve().then(load).catch(error => {
    if (typeof error === "object" && error !== null) quietFailures.add(error)
  }).finally(() => { chunksAhead-- })
}

type IdleHost = {
  requestIdleCallback?: (run: () => void, options?: { timeout: number }) => number
  cancelIdleCallback?: (id: number) => void
  setTimeout: (run: () => void, ms: number) => number
  clearTimeout: (id: number) => void
}

/** Preloads a chunk once the page has nothing more urgent to do. Returns a cancel for an effect cleanup. */
export function preloadChunkWhenIdle(load: () => Promise<unknown>, host: IdleHost = window): () => void {
  const run = () => preloadChunk(load)
  // Safari has no idle callback, so it waits a moment instead.
  if (!host.requestIdleCallback || !host.cancelIdleCallback) {
    const timer = host.setTimeout(run, 1500)
    return () => host.clearTimeout(timer)
  }
  const idle = host.requestIdleCallback(run, { timeout: 5000 })
  return () => host.cancelIdleCallback?.(idle)
}

type ChunkErrorEventLike = {
  preventDefault?: () => void
  /** The error of a failed fetch, on the build tool's own event. */
  payload?: unknown
  error?: unknown
  message?: unknown
  reason?: unknown
}

export function installChunkReloadHandlers(
  target: { addEventListener(type: string, listener: (event: ChunkErrorEventLike) => void): void },
  deps: ChunkReloadDeps,
): void {
  // Vite dispatches this when a chunk (or one of its preloaded deps) of a
  // dynamic import fails to load. preventDefault suppresses the rethrow, but
  // only when we actually reload — otherwise let React surface the error.
  target.addEventListener("vite:preloadError", (event) => {
    // A chunk fetched ahead of need may fail quietly. This event does not say which fetch failed, but it carries
    // the error the import then rejects with. So while an early fetch is pending, wait for preloadChunk to take
    // that error as its own. If it does not, a fetch somebody asked for failed, and the page reloads as usual.
    if (chunksAhead > 0) {
      const error = event.payload
      setTimeout(() => { if (!isQuietFailure(error)) reloadOnceOnChunkError(deps) }, 0)
      return
    }
    if (reloadOnceOnChunkError(deps)) event.preventDefault?.()
  })
  target.addEventListener("error", (event) => {
    if (isChunkLoadError(event.error) || isChunkLoadError(event.message)) reloadOnceOnChunkError(deps)
  })
  target.addEventListener("unhandledrejection", (event) => {
    if (isChunkLoadError(event.reason)) reloadOnceOnChunkError(deps)
  })
}
