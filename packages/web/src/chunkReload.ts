// After a deploy, a cached index.html can reference fingerprinted chunks that
// no longer exist; one reload fetches the new index.html and recovers. The
// sessionStorage guard keeps a genuinely broken deploy from turning that
// recovery into an infinite reload loop.
const RELOAD_STATE_KEY = "commit:chunk-reload"
const RELOAD_WINDOW_MS = 60_000

const chunkErrorMessages = [
  "Failed to fetch dynamically imported module",
  "Importing a module script failed",
  "error loading dynamically imported module",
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
}

/** Reloads the page unless this URL already got its one recent attempt. Returns whether it reloaded. */
export function reloadOnceOnChunkError(deps: ChunkReloadDeps): boolean {
  const href = deps.href()
  const now = deps.now()
  let previous: { href?: unknown; at?: unknown } | null = null
  try {
    previous = JSON.parse(deps.storage.getItem(RELOAD_STATE_KEY) ?? "null")
  } catch {
    previous = null
  }
  if (previous && previous.href === href && typeof previous.at === "number" && now - previous.at < RELOAD_WINDOW_MS) {
    return false
  }
  try {
    deps.storage.setItem(RELOAD_STATE_KEY, JSON.stringify({ href, at: now }))
  } catch {
    // Without storage the attempt can't be recorded, so reloading could loop forever.
    return false
  }
  deps.reload()
  return true
}

type ChunkErrorEventLike = {
  preventDefault?: () => void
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
    if (reloadOnceOnChunkError(deps)) event.preventDefault?.()
  })
  target.addEventListener("error", (event) => {
    if (isChunkLoadError(event.error) || isChunkLoadError(event.message)) reloadOnceOnChunkError(deps)
  })
  target.addEventListener("unhandledrejection", (event) => {
    if (isChunkLoadError(event.reason)) reloadOnceOnChunkError(deps)
  })
}
