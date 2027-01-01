/** Sizes for the daily spend chart, in CSS pixels of the space it is drawn in. */
export interface UsageChartLayout {
  width: number
  height: number
  padLeft: number
  padRight: number
  padTop: number
  padBottom: number
  plotW: number
  plotH: number
  slotW: number
  barW: number
  /** Every nth day gets a date label. */
  labelInterval: number
  /** How many days before the last one a date label must be, so it does not run into the last day's label. */
  lastLabelGap: number
}

const WIDE_WIDTH = 920
const COMPACT_BELOW = 560
const MIN_WIDTH = 240
/** Room one "Dec 27" label needs so neighbours do not touch. */
export const USAGE_CHART_LABEL_WIDTH = 52

/**
 * Lays the chart out at the width it is actually shown at, so axis text keeps its size
 * on a phone. A fixed 920px drawing scaled down to 300px left the labels about 4px tall.
 */
export function usageChartLayout(containerWidth: number | null, days: number): UsageChartLayout {
  const width = Math.max(MIN_WIDTH, Math.round(containerWidth && containerWidth > 0 ? containerWidth : WIDE_WIDTH))
  const compact = width < COMPACT_BELOW
  const height = compact ? 220 : 248
  const padLeft = compact ? 42 : 56
  const padRight = compact ? 44 : 60
  const padTop = 16
  const padBottom = 34
  const plotW = width - padLeft - padRight
  const plotH = height - padTop - padBottom
  const slotW = days > 0 ? plotW / days : plotW
  const barW = Math.max(compact ? 1.5 : 4, Math.min(24, slotW * 0.68))
  const byCount = days <= 10 ? 1 : days <= 31 ? 4 : 12
  const byWidth = Math.ceil(days / Math.max(1, Math.floor(plotW / USAGE_CHART_LABEL_WIDTH)))
  const labelInterval = Math.max(byCount, byWidth)
  // The last day is always labelled, so the label before it keeps a full label width away from it.
  const lastLabelGap = Math.max(Math.ceil(labelInterval / 2), Math.ceil(USAGE_CHART_LABEL_WIDTH / slotW))
  return { width, height, padLeft, padRight, padTop, padBottom, plotW, plotH, slotW, barW, labelInterval, lastLabelGap }
}

/** Whether the day at `index` shows its date: every nth day, and always the last one. */
export function showsUsageChartLabel(index: number, days: number, layout: Pick<UsageChartLayout, "labelInterval" | "lastLabelGap">): boolean {
  if (index === days - 1) return true
  return index % layout.labelInterval === 0 && days - 1 - index >= layout.lastLabelGap
}

/** The day under a pointer, from its x position within the drawn chart. Null outside the plot or with no days. */
export function usageChartIndexAt(offsetX: number, renderedWidth: number, layout: UsageChartLayout, days: number): number | null {
  if (days <= 0 || renderedWidth <= 0) return null
  const x = (offsetX / renderedWidth) * layout.width - layout.padLeft
  if (x < 0 || x > layout.plotW) return null
  return Math.min(days - 1, Math.floor(x / layout.slotW))
}
