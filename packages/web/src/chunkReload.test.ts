import assert from "node:assert/strict"
import test from "node:test"
import {
  installChunkReloadHandlers,
  loadAhead,
  isChunkLoadError,
  reloadOnceOnChunkError,
  type ChunkReloadDeps,
} from "./chunkReload"

function fakeDeps(overrides: Partial<ChunkReloadDeps> = {}) {
  const map = new Map<string, string>()
  const calls = { reloads: 0 }
  const state = { now: 1_700_000_000_000, href: "https://moyai.example.com/sessions/sess-1" }
  const deps: ChunkReloadDeps = {
    storage: {
      getItem: key => map.get(key) ?? null,
      setItem: (key, value) => { map.set(key, value) },
    },
    reload: () => { calls.reloads++ },
    now: () => state.now,
    href: () => state.href,
    build: "https://moyai.example.com/assets/index-12345678.js",
    ...overrides,
  }
  return { deps, calls, state, map }
}

test("reloads once for a chunk error and refuses to loop on repeats", () => {
  const { deps, calls } = fakeDeps()
  assert.equal(reloadOnceOnChunkError(deps), true)
  assert.equal(calls.reloads, 1)
  // The reloaded page hits the same failure again: no second reload.
  assert.equal(reloadOnceOnChunkError(deps), false)
  assert.equal(reloadOnceOnChunkError(deps), false)
  assert.equal(calls.reloads, 1)
})

test("allows a fresh attempt on a different URL or after the window expires", () => {
  const { deps, calls, state } = fakeDeps()
  assert.equal(reloadOnceOnChunkError(deps), true)
  state.href = "https://moyai.example.com/settings"
  assert.equal(reloadOnceOnChunkError(deps), true)
  assert.equal(reloadOnceOnChunkError(deps), false)
  state.now += 61_000
  assert.equal(reloadOnceOnChunkError(deps), true)
  assert.equal(calls.reloads, 3)
})

test("allows a new build to recover on the same URL without retrying an older build", () => {
  const { deps, calls } = fakeDeps()
  const newBuild = { ...deps, build: "https://moyai.example.com/assets/index-87654321.js" }
  assert.equal(reloadOnceOnChunkError(deps), true)
  assert.equal(reloadOnceOnChunkError(newBuild), true)
  assert.equal(reloadOnceOnChunkError(deps), false)
  assert.equal(reloadOnceOnChunkError(newBuild), false)
  assert.equal(calls.reloads, 2)
})

test("does not reload at all when sessionStorage is unavailable", () => {
  const { deps, calls } = fakeDeps({
    storage: {
      getItem: () => { throw new Error("denied") },
      setItem: () => { throw new Error("denied") },
    },
  })
  assert.equal(reloadOnceOnChunkError(deps), false)
  assert.equal(calls.reloads, 0)
})

test("tolerates corrupt stored state by treating it as a first failure", () => {
  const { deps, calls, map } = fakeDeps()
  map.set("moyai:chunk-reload", "{not json")
  assert.equal(reloadOnceOnChunkError(deps), true)
  assert.equal(calls.reloads, 1)
})

test("isChunkLoadError matches the browsers' dynamic import failures", () => {
  assert.equal(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: https://x/assets/a-12345678.js")), true)
  assert.equal(isChunkLoadError(new TypeError("Importing a module script failed.")), true)
  assert.equal(isChunkLoadError(new TypeError("error loading dynamically imported module")), true)
  assert.equal(isChunkLoadError("Uncaught TypeError: Failed to fetch dynamically imported module"), true)
  assert.equal(isChunkLoadError(new Error("Cannot read properties of undefined")), false)
  assert.equal(isChunkLoadError("ResizeObserver loop limit exceeded"), false)
  assert.equal(isChunkLoadError(undefined), false)
  assert.equal(isChunkLoadError({ message: "Failed to fetch dynamically imported module" }), false)
})

function fakeTarget() {
  const listeners = new Map<string, Array<(event: object) => void>>()
  return {
    addEventListener(type: string, listener: (event: object) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener])
    },
    dispatch(type: string, event: object = {}) {
      for (const listener of listeners.get(type) ?? []) listener(event)
    },
  }
}

test("vite:preloadError reloads once and only suppresses the rethrow then", () => {
  const { deps, calls } = fakeDeps()
  const target = fakeTarget()
  installChunkReloadHandlers(target, deps)
  let prevented = 0
  target.dispatch("vite:preloadError", { preventDefault: () => { prevented++ } })
  assert.equal(calls.reloads, 1)
  assert.equal(prevented, 1)
  // Second failure on the same URL: no reload, and the error must propagate
  // so the ErrorBoundary can show its fallback.
  target.dispatch("vite:preloadError", { preventDefault: () => { prevented++ } })
  assert.equal(calls.reloads, 1)
  assert.equal(prevented, 1)
})

test("a chunk fetched ahead of need can fail without reloading the page under the person", async () => {
  const { deps, calls } = fakeDeps()
  const target = fakeTarget()
  installChunkReloadHandlers(target, deps)
  let prevented = 0
  let fail = (_error: Error) => {}
  const ahead = loadAhead(() => new Promise((_resolve, reject) => { fail = reject }))
  // Vite reports the failed fetch before the load rejects. Nobody is waiting on it, so nothing reloads.
  target.dispatch("vite:preloadError", { preventDefault: () => { prevented++ } })
  fail(new TypeError("Failed to fetch dynamically imported module: /assets/Transcript-12345678.js"))
  await ahead
  assert.equal(calls.reloads, 0)
  assert.equal(prevented, 0)
  // The same failure from a load that is needed still reloads.
  target.dispatch("vite:preloadError", { preventDefault: () => { prevented++ } })
  assert.equal(calls.reloads, 1)
  assert.equal(prevented, 1)
})

test("chunks fetched ahead together stay covered until the last one settles", async () => {
  const { deps, calls } = fakeDeps()
  const target = fakeTarget()
  installChunkReloadHandlers(target, deps)
  const failed = new TypeError("Failed to fetch dynamically imported module: /assets/Transcript-12345678.js")
  let failSecond = (_error: Error) => {}
  const ahead = loadAhead(() => Promise.reject(failed), () => new Promise((_resolve, reject) => { failSecond = reject }))
  // The first chunk has failed and been reported. The second is still on its way.
  target.dispatch("vite:preloadError", {})
  await new Promise(resolve => setTimeout(resolve, 0))
  target.dispatch("vite:preloadError", {})
  failSecond(failed)
  await ahead
  assert.equal(calls.reloads, 0)
  // A load that throws before it returns a promise is covered too.
  await loadAhead(() => { throw failed })
  target.dispatch("vite:preloadError", {})
  assert.equal(calls.reloads, 1)
})

test("global error and unhandledrejection handlers only react to chunk failures", () => {
  const { deps, calls } = fakeDeps()
  const target = fakeTarget()
  installChunkReloadHandlers(target, deps)
  target.dispatch("error", { error: new Error("some unrelated crash") })
  target.dispatch("unhandledrejection", { reason: new Error("network flake") })
  assert.equal(calls.reloads, 0)
  target.dispatch("unhandledrejection", { reason: new TypeError("Failed to fetch dynamically imported module: https://x/assets/a.js") })
  assert.equal(calls.reloads, 1)
  // Already reloaded for this URL — a script error reported only via message must not loop.
  target.dispatch("error", { message: "Importing a module script failed." })
  assert.equal(calls.reloads, 1)
})
