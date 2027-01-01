import assert from "node:assert/strict"
import test from "node:test"
import { createElement, Suspense } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  installChunkReloadHandlers,
  isChunkLoadError,
  preloadChunk,
  preloadChunkWhenIdle,
  reloadOnceOnChunkError,
  type ChunkReloadDeps,
} from "./chunkReload"
import { lazyChunk } from "./lazyChunk"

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

test("a chunk fetched ahead of need fails quietly, and one that was asked for meanwhile still reloads the page", async () => {
  const { deps, calls } = fakeDeps()
  const target = fakeTarget()
  installChunkReloadHandlers(target, deps)
  const settle = () => new Promise(resolve => setTimeout(resolve, 5))
  let fail!: (error: Error) => void
  let prevented = 0
  preloadChunk(() => new Promise((_, reject) => { fail = reject }))
  await Promise.resolve()
  // The build tool reports the failed fetch with its error, then rejects the import with that same error.
  const early = new TypeError("Failed to fetch dynamically imported module: https://x/assets/Settings-12345678.js")
  target.dispatch("vite:preloadError", { payload: early, preventDefault: () => { prevented++ } })
  fail(early)
  await settle()
  assert.equal(calls.reloads, 0, "nobody opened the page this chunk belongs to")
  assert.equal(prevented, 0, "the error still reaches preloadChunk, which drops it")

  // A second early fetch is still on its way when a chunk somebody asked for fails.
  let arrive!: () => void
  preloadChunk(() => new Promise<void>(resolve => { arrive = resolve }))
  await Promise.resolve()
  target.dispatch("vite:preloadError", { payload: new TypeError("Failed to fetch dynamically imported module: https://x/assets/PdfPreview-12345678.js") })
  assert.equal(calls.reloads, 0, "not decided until the early fetch had its chance to claim the error")
  await settle()
  assert.equal(calls.reloads, 1)
  arrive()
  await settle()
})

test("a loader that throws before it returns a promise is dropped like any other failed preload", async () => {
  const { deps, calls } = fakeDeps()
  const target = fakeTarget()
  installChunkReloadHandlers(target, deps)
  preloadChunk(() => { throw new Error("no loader") })
  await new Promise(resolve => setImmediate(resolve))
  target.dispatch("vite:preloadError", {})
  assert.equal(calls.reloads, 1, "a finished preload no longer holds reloads back")
})

test("an idle preload waits for the idle callback, falls back to a timer, and can be cancelled", async () => {
  const loads: string[] = []
  const load = (name: string) => async () => { loads.push(name) }
  const idle: Array<(() => void) | undefined> = []
  const timers: Array<{ run: () => void; ms: number } | undefined> = []
  const timerHost = {
    setTimeout: (run: () => void, ms: number) => timers.push({ run, ms }) - 1,
    clearTimeout: (id: number) => { timers[id] = undefined },
  }
  const idleHost = {
    ...timerHost,
    requestIdleCallback: (run: () => void) => idle.push(run) - 1,
    cancelIdleCallback: (id: number) => { idle[id] = undefined },
  }
  const settle = () => new Promise(resolve => setImmediate(resolve))

  preloadChunkWhenIdle(load("idle"), idleHost)
  const cancel = preloadChunkWhenIdle(load("cancelled"), idleHost)
  assert.deepEqual(loads, [], "nothing is fetched until the page is idle")
  assert.equal(timers.length, 0)
  cancel()
  for (const run of idle) run?.()
  await settle()
  assert.deepEqual(loads, ["idle"])

  // Safari has no idle callback.
  preloadChunkWhenIdle(load("timer"), timerHost)
  const cancelTimer = preloadChunkWhenIdle(load("cancelled timer"), timerHost)
  cancelTimer()
  assert.ok(timers[0] && timers[0].ms > 0)
  for (const timer of timers) timer?.run()
  await settle()
  assert.deepEqual(loads, ["idle", "timer"])
})

test("a chunk that is already here draws at once, and one that is not shows the fallback first", async () => {
  const section = () => lazyChunk(async () => ({ title }: { title: string }) => createElement("h1", null, title))
  const draw = (Section: ReturnType<typeof section>) =>
    renderToStaticMarkup(createElement(Suspense, { fallback: "Loading settings…" }, createElement(Section, { title: "Harnesses" })))
  const unfetched = section()
  assert.doesNotMatch(draw(unfetched), /<h1>/, "an unfetched chunk cannot draw yet")
  assert.match(draw(unfetched), /Loading settings…/)
  // The first draw after the chunk arrived is the one React.lazy alone would spend on the fallback.
  const fetched = section()
  await fetched.load()
  assert.equal(draw(fetched), "<h1>Harnesses</h1>")
})

test("a chunk is fetched once however often it is asked for, and a failed fetch stays failed", async () => {
  let fetches = 0
  const Section = lazyChunk(async () => {
    fetches++
    return () => createElement("h1", null, "Harnesses")
  })
  // The early fetch and a tap that arrives before it finished share one request, so the tap also waits for its styles.
  assert.equal(Section.load(), Section.load())
  await Section.load()
  assert.equal(fetches, 1)

  const failure = new Error("Unable to preload CSS for /assets/Settings-12345678.css")
  const Broken = lazyChunk<{ title: string }>(async () => {
    fetches++
    throw failure
  })
  const early = await Broken.load().then(() => undefined, error => error)
  const asked = await Broken.load().then(() => undefined, error => error)
  assert.equal(early, failure)
  assert.equal(asked, failure, "asking again throws the same error instead of drawing without styles")
  assert.equal(fetches, 2)
  assert.equal(isChunkLoadError(asked), true, "so the error boundary reloads once, as for any missing chunk")
})

test("a render that waits for its chunk suspends until it arrives and gets the error of a failed fetch", async () => {
  const thrown = (run: () => void) => { try { run() } catch (error) { return error } }
  const Section = lazyChunk(async () => () => createElement("h1", null, "Harnesses"))
  const waiting = thrown(Section.suspend)
  assert.equal(typeof (waiting as Promise<unknown>)?.then, "function", "React suspends on a thrown promise")
  await Section.load()
  assert.equal(thrown(Section.suspend), undefined, "nothing to wait for once the chunk is here")

  const failure = new TypeError("Failed to fetch dynamically imported module: https://x/assets/HarnessSettings-12345678.js")
  const Broken = lazyChunk(async () => { throw failure })
  await Broken.load().catch(() => {})
  // Throwing the rejected promise again would keep the loading line up and never reach the error boundary.
  assert.equal(thrown(Broken.suspend), failure)
})
