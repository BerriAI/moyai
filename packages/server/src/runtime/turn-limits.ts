// This module is bundled into the Temporal workflow, so it must stay pure.

/** Upper bound of a single durable turn activity (Temporal start-to-close). */
export const MAX_TURN_DURATION_MS = 24 * 60 * 60_000

/**
 * Sealed relay credentials are minted once at turn admission and never
 * re-issued to the runner, so they must outlive the longest legitimate turn
 * plus replica clock skew and a reattached stream draining past the activity
 * deadline. Liveness, writer epoch, sandbox identity and sign-in revocation
 * are checked live on every relay request; this bound only caps replay of a
 * leaked credential.
 */
export const RUN_CREDENTIAL_TTL_MS = MAX_TURN_DURATION_MS + 60 * 60_000
