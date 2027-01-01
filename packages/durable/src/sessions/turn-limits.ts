// This module is bundled into the Temporal workflow, so it must stay pure.

/**
 * How long one durable activity follows a turn (Temporal start-to-close). This does not
 * limit the turn: Temporal starts another attempt, which reattaches and renews credentials.
 */
export const MAX_TURN_DURATION_MS = 24 * 60 * 60_000

/** One activity window plus an allowance for replica clock skew and draining. */
export const RUN_CREDENTIAL_TTL_MS = MAX_TURN_DURATION_MS + 60 * 60_000
