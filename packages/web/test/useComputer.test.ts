import assert from "node:assert/strict"
import test from "node:test"
import { createComputerPoller, createPollSync, latestComputerState } from "../src/components/useComputer"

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

test("skip (null) is rescheduled at the current cadence — not treated as a failure", async () => {
  const delays: number[] = []
  const queued: Array<() => void> = []
  let result: boolean | null = null

  const schedule = (fn: () => void, ms: number) => { delays.push(ms); queued.push(fn) }
  const sync = async (): Promise<boolean | null> => result

  const dispose = createComputerPoller(sync, true, schedule)

  // Poll 1: skip at the 1500ms baseline.
  // If the null branch applied backoff (delay = Math.min(delay*2,30000)) instead
  // of scheduling at the current delay, delays[0] would be 3000 — assertion fails,
  // proving this test guards the poller's null branch.
  await settle()
  assert.equal(delays[0], 1500, "skip must reschedule at current cadence (1500ms), not treat as failure")

  // Poll 2: consecutive skips leave delay unchanged
  queued[0]()
  await settle()
  assert.equal(delays[1], 1500, "consecutive skips must not accumulate backoff")

  // Poll 3: first real failure after skips — backoff starts from the current 1500ms baseline
  result = false
  queued[1]()
  await settle()
  assert.equal(delays[2], 3000, "failure after skips must start backoff from the current delay")

  // Poll 4: skip while already backed off — must neither reset nor further increase delay
  result = null
  queued[2]()
  await settle()
  assert.equal(delays[3], 3000, "skip during backoff must leave the delay unchanged")

  // Poll 5: recovery after a skip-during-backoff sequence resets to 1500ms
  result = true
  queued[3]()
  await settle()
  assert.equal(delays[4], 1500, "recovery after skip-during-backoff must reset delay to 1500ms")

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

test("Computer panel auto-opens only when the display starts during an active turn", async () => {
  const { displayStarted } = await import("../src/components/useComputer")
  // Display already running when the session loads or a new prompt is sent.
  assert.equal(displayStarted(undefined, true, true), false)
  assert.equal(displayStarted(true, true, true), false)
  // Agent starts the display mid-turn.
  assert.equal(displayStarted(false, true, true), true)
  // Idle sessions and stopped displays never auto-open.
  assert.equal(displayStarted(false, true, false), false)
  assert.equal(displayStarted(false, false, true), false)
})

test("Computer panel auto-open tracks display history across polls, turns and bindings", async () => {
  const { observeDisplay } = await import("../src/components/useComputer")
  const poll = (running: boolean) => ({ running }) as unknown as import("@moyai/shared").ComputerState
  let observed = {}
  const step = (state: ReturnType<typeof poll> | undefined, supported: boolean, active: boolean) => {
    const next = observeDisplay(observed, state, supported, active)
    observed = next.observed
    return next.open
  }

  // Session loads with the display already running: baseline only.
  const loaded = poll(true)
  assert.equal(step(undefined, true, true), false)
  assert.equal(step(loaded, true, true), false)
  // Next prompt, display still running: no reopen.
  assert.equal(step(poll(true), true, false), false)
  assert.equal(step(poll(true), true, true), false)
  // Display stops, then the agent starts it mid-turn: open once.
  assert.equal(step(poll(false), true, true), false)
  assert.equal(step(poll(true), true, true), true)
  assert.equal(step(poll(true), true, true), false)

  // Binding change (new session or writerEpoch): the old state is ignored
  // until a fresh poll lands, and that poll is a new baseline.
  observed = { stale: loaded }
  assert.equal(step(loaded, true, true), false)
  assert.equal(step(poll(true), true, true), false)

  // A mid-turn start seen before the harness confirms support still opens.
  observed = {}
  assert.equal(step(poll(false), false, true), false)
  const started = poll(true)
  assert.equal(step(started, false, true), false)
  assert.equal(step(started, true, true), true)
  assert.equal(step(poll(true), true, true), false)
})

test("a poll that finds nothing new keeps the state it had, so the session view is not drawn again", () => {
  const state = (fields: object = {}) => ({
    available: true, running: true, controlled: false, recording: false, request: null,
    media: [{ id: "shot-1", kind: "screenshot" as const, createdAt: "2026-01-01T00:00:00Z" }], ...fields,
  }) as Parameters<typeof latestComputerState>[1]
  const first = state()
  assert.equal(latestComputerState(undefined, first), first)
  assert.equal(latestComputerState(first, state()), first, "an identical answer is the same object")
  for (const changed of [state({ running: false }), state({ request: { id: "r", reason: "Sign in", signIn: true } }), state({ media: [] })]) {
    assert.equal(latestComputerState(first, changed), changed)
  }
})
