import { z } from "zod"

/** The two things the realtime voice model can ask the browser to do in a session. */
export const TALK_SEND = "send_to_agent"
export const TALK_STOP = "stop_agent"

/**
 * One thing said aloud in a call, by the person or by the voice. Kept in the session as a `talk_turn` event, so the
 * call can be read back once it is over. `id` is the realtime item it came from, which tells a repeat apart.
 */
export const TalkTurnSchema = z.object({
  id: z.string().min(1).max(128),
  role: z.enum(["user", "assistant"]),
  text: z.string().trim().min(1).max(8000),
}).strict()
export type TalkTurn = z.infer<typeof TalkTurnSchema>

export const TalkTurns = z.array(TalkTurnSchema).min(1).max(200)
export const TalkTurnsInputSchema = z.object({ turns: TalkTurns }).strict()
