import type { NodePgDatabase } from "drizzle-orm/node-postgres"

/** How the local store treats a slice method: a write is on disk before its caller continues. */
export type SliceOperation = "read" | "write"

/** The in-memory half of a slice. Its snapshot fields sit beside the store's own in the local store file. */
export interface MemorySlice {
  /** Data only, under field names no other slice uses. */
  snapshot(): Record<string, unknown>
  /** Replaces the data with a snapshot that has already been checked against `snapshot()`. */
  restore(snapshot: Record<string, unknown>): void
}

/**
 * Storage one feature owns. The store hands out one instance per store, so calls made inside
 * `withSession` and the other store transactions run in that transaction.
 */
export interface StoreSlice<T extends object> {
  readonly id: string
  /** Every method chooses a persistence policy at compile time. */
  readonly operations: Record<keyof T, SliceOperation>
  postgres(db: NodePgDatabase<Record<string, unknown>>): T
  memory(): T & MemorySlice
}

export function defineStoreSlice<T extends object>(slice: StoreSlice<T>): StoreSlice<T> {
  return slice
}
