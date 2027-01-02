import { z } from "zod"

/** The two things the realtime voice model can ask the browser to do in a session. */
export const TALK_SEND = "send_to_agent"
export const TALK_STOP = "stop_agent"

export const TALK_TURN_CHARS = 2000

/**
 * One thing said aloud in a call, by the person or by the voice. Kept in the session as a `talk_turn` event, so the
 * call can be read back once it is over. `id` is the realtime item it came from, which tells a repeat apart.
 */
export const TalkTurnSchema = z.object({
  id: z.string().regex(/^[\w-]{1,128}$/),
  role: z.enum(["user", "assistant"]),
  // Long enough for minutes of speech. A null character cannot be stored.
  text: z.string().trim().min(1).max(TALK_TURN_CHARS).regex(/^[^\0]*$/),
}).strict()
export type TalkTurn = z.infer<typeof TalkTurnSchema>

// A full batch of the longest turns stays under the 1 MiB a request body may be.
export const TalkTurns = z.array(TalkTurnSchema).min(1).max(100)
export const TalkTurnsInputSchema = z.object({ turns: TalkTurns }).strict()
