// This module is bundled into the Temporal workflow, so it must stay pure.

/** Upper bound of a single durable turn activity (Temporal start-to-close). */
export const MAX_TURN_DURATION_MS = 24 * 60 * 60_000

/** One activity window plus an allowance for replica clock skew and draining. */
export const RUN_CREDENTIAL_TTL_MS = MAX_TURN_DURATION_MS + 60 * 60_000
