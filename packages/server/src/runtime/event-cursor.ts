import { eventIsWork, type Store } from "../db/store.js"

/** Whether nothing but cheers was appended between two cursors. A teammate's cheer never makes the owner's change wait. */
export async function onlyCheersSince(store: Store, sessionId: string, sinceSeq: number, currentSeq: number): Promise<boolean> {
  if (currentSeq === sinceSeq) return true
  if (currentSeq < sinceSeq) return false
  return (await store.listEvents(sessionId, sinceSeq)).every(event => !eventIsWork(event.kind))
}

/** Whether work was appended between two cursors. A failed checkpoint and a cheer are not work that a change must wait for. */
export async function hasBlockingEventsSince(
  store: Store,
  sessionId: string,
  sinceSeq: number,
  currentSeq: number,
  allowFollowupTaskResult = false,
): Promise<boolean> {
  if (currentSeq === sinceSeq) return false
  if (currentSeq < sinceSeq) return true
  const events = await store.listEvents(sessionId, sinceSeq)
  return events.some(event =>
    event.kind !== "sandbox_checkpoint_failed" && eventIsWork(event.kind) &&
    (!allowFollowupTaskResult || event.kind !== "task_result" || !event.payload.followup),
  )
}
