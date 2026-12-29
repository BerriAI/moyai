import type { CheckpointStorage } from "./storage.js"

/** Runner request budget for bundling and uploading when the backend has no relay deadline of its own. */
export const CHECKPOINT_RUNNER_BUDGET_MS = 90_000
/** Slack past the request deadline before another worker may treat a "checkpointing" session as abandoned. */
export const CHECKPOINT_RECOVERY_MARGIN_MS = 30_000

/** How long a session sits idle before its workspace is saved while the sandbox keeps running. */
export const LIVE_SAVE_IDLE_MS = 30_000
/** A follow-up message waits for a save in progress, so a live save gets far less time than a release. */
export const LIVE_SAVE_BUDGET_MS = 30_000
export const LIVE_SAVE_ARCHIVE_BUDGET_MS = 15_000
/** Larger workspaces are saved only on release: storing them after every turn would multiply archive storage. */
export const LIVE_SAVE_MAX_BYTES = 64 * 1024 * 1024
/** Most live saves one server runs at once. */
export const LIVE_SAVE_CONCURRENCY = 4

/** Most time a renewable provider may spend extending the sandbox lease before the runner request starts. */
export const CHECKPOINT_LEASE_RENEWAL_WINDOW_MS = 30_000

/**
 * How long the lifecycle waits for the runner's `/checkpoint` response. A backend that bounds its own
 * transfers (the PostgreSQL relay) gets the bundling allowance plus that transfer deadline, so an upload
 * the relay still accepts never outlives its caller. Other backends keep the base budget.
 */
export function checkpointRunnerBudgetMs(storage: Pick<CheckpointStorage, "checkpointTransferTimeoutMs">): number {
  return CHECKPOINT_RUNNER_BUDGET_MS + (storage.checkpointTransferTimeoutMs ?? 0)
}

/**
 * A checkpoint left in progress this long after it started has no live runner request behind it. The clock
 * starts when the status flips, so providers that renew the lease first also get the renewal window.
 */
export function checkpointAbandonedAfterMs(
  storage: Pick<CheckpointStorage, "checkpointTransferTimeoutMs">, renewable = false,
): number {
  return (renewable ? CHECKPOINT_LEASE_RENEWAL_WINDOW_MS : 0) + checkpointRunnerBudgetMs(storage) + CHECKPOINT_RECOVERY_MARGIN_MS
}
