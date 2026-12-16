import assert from "node:assert/strict"
import test from "node:test"
import { createComputerPoller } from "../src/components/useComputer"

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

test("action-in-progress skip rescheduled at current cadence without counting as failure", async () => {
  const delays: number[] = []
  const queued: Array<() => void> = []
  let result: boolean | null = null

  const schedule = (fn: () => void, ms: number) => { delays.push(ms); queued.push(fn) }
  const sync = async (): Promise<boolean | null> => result

  const dispose = createComputerPoller(sync, true, schedule)

  // Poll 1: skip at the initial 1500ms baseline — must not count as a failure
  await settle()
  assert.equal(delays[0], 1500, "skip must reschedule at current cadence (1500ms), not treat as failure")

  // Poll 2: consecutive skips leave delay unchanged
  queued[0]()
  await settle()
  assert.equal(delays[1], 1500, "consecutive skips must not accumulate backoff")

  // Poll 3: real failure after skips — first backoff step from the current 1500ms baseline
  result = false
  queued[1]()
  await settle()
  assert.equal(delays[2], 3000, "failure after skips must start backoff from the current delay")

  // Poll 4: skip while delay is backed off — must not reset it to 1500ms
  result = null
  queued[2]()
  await settle()
  assert.equal(delays[3], 3000, "skip during backoff must leave the delay unchanged")

  // Poll 5: recovery resets to 1500ms even after a skip-during-backoff sequence
  result = true
  queued[3]()
  await settle()
  assert.equal(delays[4], 1500, "recovery after skip-during-backoff must reset delay to 1500ms")

  dispose()
})
