import type { CheckpointStorage } from "./storage.js"

/** Runner request budget for bundling and uploading when the backend has no relay deadline of its own. */
export const CHECKPOINT_RUNNER_BUDGET_MS = 90_000
/** Slack past the request deadline before another worker may treat a "checkpointing" session as abandoned. */
export const CHECKPOINT_RECOVERY_MARGIN_MS = 30_000

/**
 * How long the lifecycle waits for the runner's `/checkpoint` response. A backend that bounds its own
 * transfers (the PostgreSQL relay) gets the bundling allowance plus that transfer deadline, so an upload
 * the relay still accepts never outlives its caller. Other backends keep the base budget.
 */
export function checkpointRunnerBudgetMs(storage: Pick<CheckpointStorage, "checkpointTransferTimeoutMs">): number {
  return CHECKPOINT_RUNNER_BUDGET_MS + (storage.checkpointTransferTimeoutMs ?? 0)
}

/** A checkpoint left in progress this long after it started has no live runner request behind it. */
export function checkpointAbandonedAfterMs(storage: Pick<CheckpointStorage, "checkpointTransferTimeoutMs">): number {
  return checkpointRunnerBudgetMs(storage) + CHECKPOINT_RECOVERY_MARGIN_MS
}
