// A running page can still request fingerprinted chunks from an older deploy.
// Reload once per URL and build to fetch fresh HTML without looping if that
// build still cannot load. A different build gets its own recovery attempt.
const RELOAD_STATE_KEY = "moyai:chunk-reload"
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

// A chunk fetched before anyone asked for it can fail with nobody waiting. Reloading then would drop what the
// person is typing, so its failure is left to the load that needs the chunk.
let loadsAhead = 0

/** Runs chunk loads that nothing is waiting on. It never rejects and never reloads the page, and it lasts until
    every load has settled, so one that fails after another is still covered. */
export async function loadAhead(...loads: (() => Promise<unknown>)[]): Promise<void> {
  loadsAhead++
  try {
    // The load that needs a chunk reports its failure, so the outcomes are dropped here.
    await Promise.allSettled(loads.map(async load => load()))
  } finally {
    loadsAhead--
  }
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
    if (loadsAhead) return
    if (reloadOnceOnChunkError(deps)) event.preventDefault?.()
  })
  target.addEventListener("error", (event) => {
    if (isChunkLoadError(event.error) || isChunkLoadError(event.message)) reloadOnceOnChunkError(deps)
  })
  target.addEventListener("unhandledrejection", (event) => {
    if (isChunkLoadError(event.reason)) reloadOnceOnChunkError(deps)
  })
}
