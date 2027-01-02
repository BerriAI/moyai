/** Validate the versioned snapshot structure before replacing any live data. Its disk checksum protects values. */
export function assertSnapshot<T>(shape: T, value: unknown): asserts value is T {
  if (shape instanceof Map) {
    if (!(value instanceof Map)) throw new Error("Invalid local store map")
  } else if (shape instanceof Set) {
    if (!(value instanceof Set)) throw new Error("Invalid local store set")
  } else if (Array.isArray(shape)) {
    if (!Array.isArray(value)) throw new Error("Invalid local store list")
  } else if (typeof shape === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Invalid local store counter")
  } else {
    if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) throw new Error("Invalid local store data")
    const expected = Object.keys(shape as object).sort()
    if (JSON.stringify(expected) !== JSON.stringify(Object.keys(value).sort())) throw new Error("Invalid local store fields")
    for (const key of expected) assertSnapshot((shape as Record<string, unknown>)[key], (value as Record<string, unknown>)[key])
  }
}
