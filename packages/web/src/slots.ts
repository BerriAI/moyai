/** One contribution to a named UI slot. */
export interface SlotEntry {
  id: string
}

/** A named place in the web app that renders whatever is registered for it. */
export interface Slot<T extends SlotEntry> {
  name: string
  /** Adds an entry and returns a function that removes it. Ids are unique within a slot. */
  register(entry: T): () => void
  get(id: string): T | undefined
  /** Entries in the order they were registered. The same array until an entry is added or removed. */
  list(): readonly T[]
  /** Calls back after an entry is added or removed, so a view can draw the slot again. Returns a function that stops. */
  subscribe(listener: () => void): () => void
}

export function createSlot<T extends SlotEntry>(name: string): Slot<T> {
  let entries: readonly T[] = []
  const listeners = new Set<() => void>()
  const set = (next: readonly T[]) => {
    entries = next
    for (const listener of [...listeners]) listener()
  }
  return {
    name,
    register(entry) {
      if (entries.some(item => item.id === entry.id)) throw new Error(`${name} already has an entry named "${entry.id}"`)
      set([...entries, entry])
      return () => { if (entries.includes(entry)) set(entries.filter(item => item !== entry)) }
    },
    get: id => entries.find(item => item.id === id),
    list: () => entries,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
