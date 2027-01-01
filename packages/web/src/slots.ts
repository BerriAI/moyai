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
  /** Entries in the order they were registered. */
  list(): readonly T[]
}

export function createSlot<T extends SlotEntry>(name: string): Slot<T> {
  let entries: readonly T[] = []
  return {
    name,
    register(entry) {
      if (entries.some(item => item.id === entry.id)) throw new Error(`${name} already has an entry named "${entry.id}"`)
      entries = [...entries, entry]
      return () => { entries = entries.filter(item => item !== entry) }
    },
    get: id => entries.find(item => item.id === id),
    list: () => entries,
  }
}
