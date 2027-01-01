/** The rows a conversation draws first, enough to fill a screen, and how many earlier ones the step after adds. */
export const LATEST_ROWS = 3
export const EARLIER_ROWS = 6
/** Later steps add up to this many rows, as long as the page lays a step out within this many milliseconds. */
const MOST_EARLIER_ROWS = 24
const STEP_BUDGET = 60

/**
 * How many rows the next step of history adds, given how many the last one added and how long the page took to lay
 * them out. Every step draws the whole transcript again, so a long conversation in small steps pays for its length
 * many times over. Steps double while the device keeps up, and shrink when one held the page too long.
 */
export function nextStep(rows: number, took: number) {
  const fitting = took > 0 ? Math.floor(rows * STEP_BUDGET / took) : Infinity
  return Math.max(EARLIER_ROWS, Math.min(rows * 2, fitting, MOST_EARLIER_ROWS))
}
