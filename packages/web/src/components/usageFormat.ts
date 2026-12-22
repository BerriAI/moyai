/** Dollars always carry cents, so columns of amounts line up. */
export function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "–"
  if (value > 0 && value < 0.01) return "<$0.01"
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function formatAxisUsd(value: number): string {
  if (value >= 1000) return `$${Number((value / 1000).toFixed(2))}k`
  return Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`
}

export function formatCompactNumber(value: number): string {
  return value.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 })
}

/** Round axis values from zero up to the first step at or above the maximum. */
export function axisTicks(max: number): number[] {
  const target = Math.max(max, 0.04) / 4
  const magnitude = 10 ** Math.floor(Math.log10(target))
  const step = [1, 2, 2.5, 5, 10].map(n => n * magnitude).find(n => n >= target * 0.999) ?? 10 * magnitude
  const count = Math.max(1, Math.ceil(max / step - 1e-9))
  return Array.from({ length: count + 1 }, (_, index) => Number((index * step).toPrecision(6)))
}

/** Change against the previous window. Null when there is nothing to compare with. */
export function formatDelta(current: number, previous: number | null): string | null {
  if (!previous || !Number.isFinite(previous)) return null
  const rounded = Math.round(((current - previous) / previous) * 100)
  return `${rounded > 0 ? "+" : ""}${rounded}%`
}

/** Sorts by a number, keeping rows without a value last in both directions. */
export function sortByNumber<T>(rows: T[], value: (row: T) => number | null, direction: "asc" | "desc"): T[] {
  const sign = direction === "desc" ? -1 : 1
  return [...rows].sort((a, b) => {
    const left = value(a)
    const right = value(b)
    if (left === null || right === null) return Number(left === null) - Number(right === null)
    return (left - right) * sign
  })
}
