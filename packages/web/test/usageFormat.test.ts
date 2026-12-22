import assert from "node:assert/strict"
import { test } from "node:test"
import { axisTicks, formatAxisUsd, formatCompactNumber, formatDelta, formatUsd, sortByNumber } from "../src/components/usageFormat"

test("dollar amounts always show cents", () => {
  assert.deepEqual([354, 1003.09, 7.3, 0, 0.004, null].map(formatUsd), ["$354.00", "$1,003.09", "$7.30", "$0.00", "<$0.01", "–"])
})

test("large token counts use billions", () => {
  assert.equal(formatCompactNumber(6_056_600_000), "6.1B")
})

test("axis ticks are round and cover the maximum", () => {
  assert.deepEqual(axisTicks(1891.33), [0, 500, 1000, 1500, 2000])
  assert.deepEqual(axisTicks(1000), [0, 250, 500, 750, 1000])
  for (const max of [0, 0.03, 0.7, 3, 47, 999, 5806.83, 123456]) {
    const ticks = axisTicks(max)
    assert.ok(ticks.at(-1)! >= max && ticks.length <= 6, `${max}: ${ticks}`)
    assert.equal(new Set(ticks.map(formatAxisUsd)).size, ticks.length, `${max}: ${ticks.map(formatAxisUsd)}`)
  }
})

test("no change is shown without earlier spend", () => {
  assert.equal(formatDelta(5806, 0), null)
  assert.equal(formatDelta(5806, null), null)
  assert.equal(formatDelta(150, 100), "+50%")
})

test("rows without a value sort last in both directions", () => {
  const rows = [null, 2, 5, null, 1]
  assert.deepEqual(sortByNumber(rows, row => row, "asc"), [1, 2, 5, null, null])
  assert.deepEqual(sortByNumber(rows, row => row, "desc"), [5, 2, 1, null, null])
})
