import { z } from "zod"

/**
 * Everything Moyai itself adds to the agent's environment, next to what an admin put in the
 * blueprint. The agent reads all of it, so a new name fails here. A credential goes in its
 * own secret() field of the turn request, as AGENTS.md describes.
 */
export const MoyaiTurnEnv = z.strictObject({
  MOYAI_GIT_COMMITTER: z.string(),
  // The harness calls Anthropic itself when no gateway login is set up.
  ANTHROPIC_API_KEY: z.string(),
  // Only for the bot owner's own sessions with a listed QA bot.
  MOYAI_TEST_DATABASE_URL: z.string(),
  MOYAI_TEST_TEMPORAL_ADDRESS: z.string(),
}).partial()
