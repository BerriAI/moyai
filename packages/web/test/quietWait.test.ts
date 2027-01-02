import assert from "node:assert/strict"
import test from "node:test"
import { createQuietWait, QUIET_MS, SHOWN_MS } from "../src/quietWait.js"

/** A clock the test moves by hand. */
function harness() {
  let now = 0
  let next = 0
  const timers = new Map<number, { at: number; run: () => void }>()
  const seen: boolean[] = []
  const wait = createQuietWait(shown => seen.push(shown), {
    now: () => now,
    after: (ms, run) => { timers.set(++next, { at: now + ms, run }); return next },
    cancel: timer => { timers.delete(timer as number) },
  })
  return {
    wait, seen,
    advance(ms: number) {
      const end = now + ms
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        now = due[1].at
        due[1].run()
      }
      now = end
    },
  }
}

test("work that ends inside the quiet time never shows", () => {
  const { wait, seen, advance } = harness()
  wait.set(true)
  advance(QUIET_MS - 1)
  wait.set(false)
  advance(10_000)
  assert.deepEqual(seen, [])
})

test("slower work shows after the quiet time and stays for the minimum", () => {
  const { wait, seen, advance } = harness()
  wait.set(true)
  advance(QUIET_MS)
  assert.deepEqual(seen, [true])
  advance(50)
  wait.set(false)
  advance(SHOWN_MS - 51)
  assert.deepEqual(seen, [true], "still up: it has been shown for less than the minimum")
  advance(1)
  assert.deepEqual(seen, [true, false])
})

test("work that outlasts the minimum hides as soon as it ends", () => {
  const { wait, seen, advance } = harness()
  wait.set(true)
  advance(QUIET_MS + SHOWN_MS + 2_000)
  wait.set(false)
  assert.deepEqual(seen, [true, false])
})

test("a second load that starts while the indicator is up keeps it up without a gap", () => {
  const { wait, seen, advance } = harness()
  wait.set(true)
  advance(QUIET_MS + 10)
  wait.set(false)
  wait.set(true)
  advance(5_000)
  assert.deepEqual(seen, [true])
  wait.set(false)
  assert.deepEqual(seen, [true, false])
})

test("stopping cancels an indicator that was about to show", () => {
  const { wait, seen, advance } = harness()
  wait.set(true)
  wait.stop()
  advance(10_000)
  assert.deepEqual(seen, [])
})
