import assert from "node:assert/strict"
import test from "node:test"
import { USAGE_CHART_LABEL_WIDTH, showsUsageChartLabel, usageChartIndexAt, usageChartLayout } from "../src/usageChart.js"

const labelled = (width: number | null, days: number) => {
  const layout = usageChartLayout(width, days)
  return Array.from({ length: days }, (_, index) => index).filter(index => showsUsageChartLabel(index, days, layout))
}

test("keeps the desktop chart as it was before it measured itself", () => {
  for (const width of [null, 0, 920]) {
    const layout = usageChartLayout(width, 30)
    assert.deepEqual([layout.width, layout.height, layout.padLeft, layout.padRight, layout.labelInterval], [920, 248, 56, 60, 4])
  }
  assert.equal(usageChartLayout(920, 7).labelInterval, 1)
  assert.equal(usageChartLayout(920, 90).labelInterval, 12)
  assert.deepEqual(labelled(920, 7), [0, 1, 2, 3, 4, 5, 6])
  assert.deepEqual(labelled(920, 30), [0, 4, 8, 12, 16, 20, 24, 29])
  assert.deepEqual(labelled(920, 90), [0, 12, 24, 36, 48, 60, 72, 89])
})

test("draws at phone width instead of scaling a wide chart down", () => {
  const layout = usageChartLayout(298, 30)
  assert.equal(layout.width, 298)
  assert.equal(layout.height, 220)
  assert.equal(layout.plotW, 298 - 42 - 44)
  assert.ok(layout.barW <= layout.slotW, "bars stay inside their day")
})

test("date labels keep a full label width apart at every width", () => {
  for (const width of [240, 298, 320, 375, 560, 920]) {
    for (const days of [7, 14, 30, 90]) {
      const layout = usageChartLayout(width, days)
      const shown = labelled(width, days)
      assert.equal(shown.at(-1), days - 1, "the last day is always labelled")
      for (let i = 1; i < shown.length; i++) {
        const gap = (shown[i]! - shown[i - 1]!) * layout.slotW
        assert.ok(gap >= USAGE_CHART_LABEL_WIDTH, `${width}px, ${days} days: labels ${shown[i - 1]} and ${shown[i]} are ${gap.toFixed(1)}px apart`)
      }
    }
  }
})

test("a narrow container still gets a drawable chart", () => {
  const layout = usageChartLayout(120, 90)
  assert.equal(layout.width, 240)
  assert.ok(layout.plotW > 0 && layout.barW > 0)
})

test("finds the day under a finger", () => {
  const layout = usageChartLayout(300, 30)
  assert.equal(usageChartIndexAt(layout.padLeft + 1, 300, layout, 30), 0)
  assert.equal(usageChartIndexAt(layout.padLeft + layout.plotW / 2, 300, layout, 30), 15)
  assert.equal(usageChartIndexAt(layout.padLeft + layout.plotW, 300, layout, 30), 29)
  assert.equal(usageChartIndexAt(5, 300, layout, 30), null)
  assert.equal(usageChartIndexAt(299, 300, layout, 30), null)
  assert.equal(usageChartIndexAt(100, 300, layout, 0), null)
  // The chart can be drawn at a different size than its layout while a resize settles.
  assert.equal(usageChartIndexAt((layout.padLeft + layout.plotW / 2) * 2, 600, layout, 30), 15)
})
