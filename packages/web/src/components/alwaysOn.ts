// A personal memory is "always on" when the person's standing preference holds it as one line.
// The server writes that preference into every turn the person sends.
export const ALWAYS_ON_MAX = 4000

/** The one-line form a memory takes inside the preference text. */
export const alwaysOnLine = (value: string) => value.replace(/\s+/g, " ").trim()

export function isAlwaysOn(preference: string, value: string) {
  const line = alwaysOnLine(value)
  return line !== "" && preference.split("\n").some(existing => alwaysOnLine(existing) === line)
}

/** Appends the memory as a new last line. Every other line stays as written. */
export function addAlwaysOn(preference: string, value: string) {
  const line = alwaysOnLine(value)
  if (!line || isAlwaysOn(preference, value)) return preference
  const kept = preference.trimEnd()
  return kept ? kept + "\n" + line : line
}

/** Puts `to` where the `from` line was, or drops that line when `to` is null. Every other line stays as written. */
export function replaceAlwaysOn(preference: string, from: string, to: string | null) {
  const old = alwaysOnLine(from)
  const next = to === null ? "" : alwaysOnLine(to)
  if (!old || old === next) return preference
  let placed = !next || isAlwaysOn(preference, next)
  return preference.split("\n").flatMap(existing => {
    if (alwaysOnLine(existing) !== old) return [existing]
    if (placed) return []
    placed = true
    return [next]
  }).join("\n")
}

export const removeAlwaysOn = (preference: string, value: string) => replaceAlwaysOn(preference, value, null)
