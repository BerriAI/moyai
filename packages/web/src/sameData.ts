/**
 * Whether two values hold the same data. Made for what the server sends, so it follows plain objects and
 * arrays only: two of anything else, such as a Map or a Date, are the same only when they are one object.
 */
export function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
  const kind = Object.getPrototypeOf(a)
  if (kind !== Object.getPrototypeOf(b) || (kind !== Object.prototype && kind !== Array.prototype)) return false
  const names = Object.keys(a)
  if (names.length !== Object.keys(b).length) return false
  for (const name of names) {
    if (!Object.hasOwn(b, name) || !sameData((a as Record<string, unknown>)[name], (b as Record<string, unknown>)[name])) return false
  }
  return true
}

/**
 * What a state should hold after the server was asked again: the value it already holds when the answer says
 * the same, so that nothing reading it redraws. The page asks again on a timer, on focus, on return to the
 * tab and after most events, and the answer is usually the one it had.
 */
export function keepSame<T>(held: T, answer: T): T {
  return sameData(held, answer) ? held : answer
}
