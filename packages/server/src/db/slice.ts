import type { NodePgDatabase } from "drizzle-orm/node-postgres"
import type { Automation, Session } from "@moyai/shared"
import type { Store } from "./store.js"

/** How the local store treats a slice method: a write is on disk before its caller continues. */
export type SliceOperation = "read" | "write"

/** A slice method. The local store wraps and queues every one, so none may be optional or answer without a promise. */
export type SliceMethods<T> = { [K in keyof T]-?: (...args: never[]) => Promise<unknown> }

/** What a slice may save in a field: the collections and counters the local store checks on the way back in. */
export type MemorySliceField = Map<unknown, unknown> | Set<unknown> | unknown[] | number

/** The in-memory half of a slice. Its snapshot fields sit beside the store's own in the local store file. */
export interface MemorySlice {
  /** Data only, under field names neither the store nor another slice uses. */
  snapshot(): Record<string, MemorySliceField>
  /** Replaces the data with a snapshot that has already been checked against `snapshot()`. */
  restore(snapshot: Record<string, unknown>): void
  /**
   * Drops what the slice keeps for a deleted session, as `ON DELETE CASCADE` does in Postgres. It should not throw.
   * Only a slice defined with `defineSessionScopedSlice` is told, and that requires this.
   */
  sessionDeleted?(sessionId: string): void
}

/**
 * Storage one feature owns. The store hands out one instance per store, so calls made inside
 * `withSession` and the other store transactions run in that transaction.
 */
export interface StoreSlice<T extends SliceMethods<T>> {
  readonly id: string
  /** Every method chooses a persistence policy at compile time. */
  readonly operations: Record<keyof T, SliceOperation>
  postgres(db: NodePgDatabase<Record<string, unknown>>): T
  /** `store` is the in-memory store that owns the slice, for the reads Postgres does with a join. */
  memory(store: MemoryOwner): T & MemorySlice
}

/**
 * The in-memory store that owns a slice. Besides the store's own methods it gives what it holds right now,
 * without waiting, so a check over several kinds of row sees one moment in time, as one Postgres query does.
 */
export interface MemoryOwner extends Store {
  sessionsNow(): readonly Session[]
  automationsNow(): readonly Automation[]
}

/** A slice whose methods the holder does not need to know. */
export type AnyStoreSlice = StoreSlice<Record<never, never>>

const sessionScoped: AnyStoreSlice[] = []

/** Every slice defined with `defineSessionScopedSlice`. */
export function sessionScopedSlices(): readonly AnyStoreSlice[] {
  return sessionScoped
}

export function defineStoreSlice<T extends SliceMethods<T>>(slice: StoreSlice<T>): StoreSlice<T> {
  return slice
}

/** The in-memory half of a slice that keeps data per session. It has to say how to drop a deleted session's data. */
export type SessionScopedMemory = MemorySlice & Required<Pick<MemorySlice, "sessionDeleted">>

/**
 * Defines a slice that keeps data per session. Its in-memory half is told when a session is deleted, even
 * before anything has asked for the slice, so saved data never outlives its session.
 */
export function defineSessionScopedSlice<T extends SliceMethods<T>>(
  slice: StoreSlice<T> & { memory(...args: never[]): T & SessionScopedMemory },
): StoreSlice<T> {
  sessionScoped.push(slice)
  return slice
}
