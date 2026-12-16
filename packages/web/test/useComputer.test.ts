import assert from "node:assert/strict"
import test from "node:test"
import { createComputerPoller, createPollSync } from "../src/components/useComputer"

const settle = () => new Promise<void>(resolve => setImmediate(resolve))

test("watch-mode failed polls apply bounded exponential backoff, not fixed 1500ms", async () => {
  const delays: number[] = []
  const queued: Array<() => void> = []
  let result = false

  const schedule = (fn: () => void, ms: number) => { delays.push(ms); queued.push(fn) }
  const sync = async () => result

  const dispose = createComputerPoller(sync, true, schedule)

  await settle()
  assert.equal(delays[0], 3000, "first failure must back off to 3000ms (not stay at 1500ms)")

  queued[0]()
  await settle()
  assert.equal(delays[1], 6000, "second consecutive failure must back off to 6000ms")

  dispose()
})

test("watch-mode recovery resets delay to 1500ms", async () => {
  const delays: number[] = []
  const queued: Array<() => void> = []
  let result = false

  const schedule = (fn: () => void, ms: number) => { delays.push(ms); queued.push(fn) }
  const sync = async () => result

  const dispose = createComputerPoller(sync, true, schedule)
  await settle()
  assert.equal(delays[0], 3000)

  result = true
  queued[0]()
  await settle()
  assert.equal(delays[1], 1500, "successful poll after failures must reset delay to 1500ms")

  dispose()
})

test("backoff is bounded at 30 000ms", async () => {
  const delays: number[] = []
  const queued: Array<() => void> = []

  const schedule = (fn: () => void, ms: number) => { delays.push(ms); queued.push(fn) }
  const sync = async () => false

  const dispose = createComputerPoller(sync, true, schedule)
  for (let i = 0; i < 10; i++) {
    await settle()
    if (queued.length > i) queued[i]()
  }
  await settle()

  assert.ok(delays.every(d => d <= 30000), `delays must never exceed 30 000ms, got ${JSON.stringify(delays)}`)
  assert.ok(delays.includes(30000), "cap of 30 000ms must be reached before iteration 10")
  dispose()
})

test("disposed poller does not schedule further polls", async () => {
  const delays: number[] = []
  const queued: Array<() => void> = []

  const schedule = (fn: () => void, ms: number) => { delays.push(ms); queued.push(fn) }
  const sync = async () => false

  const dispose = createComputerPoller(sync, true, schedule)
  await settle()
  assert.equal(delays.length, 1)

  dispose()
  queued[0]()
  await settle()
  assert.equal(delays.length, 1, "after dispose, no further polls must be scheduled")
})

test("idle-mode successful poll stops scheduling", async () => {
  const delays: number[] = []
  const queued: Array<() => void> = []

  const schedule = (fn: () => void, ms: number) => { delays.push(ms); queued.push(fn) }
  const sync = async () => true

  const dispose = createComputerPoller(sync, false, schedule)
  await settle()

  assert.equal(delays.length, 0, "idle-mode successful poll must not schedule another poll")
  dispose()
})

// --- createPollSync: production skip-classification logic ---
// Each test targets one specific path.  Proof that the test fails when the
// corresponding check is removed is noted inline.

test("createPollSync: pending action returns null without calling sync", async () => {
  const pending = { current: true }
  const generation = { current: 5 }
  let syncCalled = false
  // Removing `if (pending.current) return null` would let sync run; then
  // generation.current becomes 6 === snap+1, so ok (true) is returned, not
  // null — assertion fails.
  const sync = async () => { syncCalled = true; return true }
  const result = await createPollSync(pending, generation, sync)()
  assert.equal(result, null, "pending action must produce null skip")
  assert.equal(syncCalled, false, "sync must not be called while an action is pending")
})

test("createPollSync: stale generation (concurrent change) returns null", async () => {
  const pending = { current: false }
  const generation = { current: 5 }
  // sync increments generation once (its own ++generation.current), then a
  // concurrent actor bumps it again, leaving generation.current at snap+2.
  // Removing the generation check would return true instead of null — fails.
  const sync = async () => { generation.current += 2; return true }
  const result = await createPollSync(pending, generation, sync)()
  assert.equal(result, null, "stale generation must produce null skip")
})

test("createPollSync: real failure (stable generation) propagates false", async () => {
  const pending = { current: false }
  const generation = { current: 5 }
  // sync does exactly one increment — the invariant for an uninterrupted read.
  // If the pending check were wrongly inverted it would short-circuit to null;
  // if the generation check fired it would also return null — both fail.
  const sync = async () => { generation.current++; return false }
  const result = await createPollSync(pending, generation, sync)()
  assert.equal(result, false, "real failure with stable generation must propagate false (triggers backoff)")
})

test("createPollSync: real success (stable generation) propagates true", async () => {
  const pending = { current: false }
  const generation = { current: 5 }
  const sync = async () => { generation.current++; return true }
  const result = await createPollSync(pending, generation, sync)()
  assert.equal(result, true, "real success with stable generation must propagate true (resets delay)")
})
