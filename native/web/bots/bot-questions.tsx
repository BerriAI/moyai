import type { SessionDetail } from "../generated/api"
import { PendingRequests } from "../messages/pending-requests"

/** Only one ordinary question can own a fresh free-text draft. */
export function botTextReply(questions: SessionDetail["bot_questions"]): string | undefined {
  return questions.length === 1 && questions[0].can_reply_with_text ? questions[0].turn_id : undefined
}

/** The server returns only parked questions this requester may answer. */
export function BotQuestions({ questions, sessionId, answered, onAccepted, onDone, onOpenComputer }: {
  questions: SessionDetail["bot_questions"]
  sessionId: string
  answered: ReadonlySet<string>
  onAccepted: (turnId: string) => void
  onDone: () => Promise<void>
  onOpenComputer: () => void
}) {
  if (!questions.length) return null
  return <section aria-label="Questions for you">
    {questions.map(({ turn_id, pending }) => <div key={turn_id} data-bot-question-turn={turn_id}>
      <PendingRequests pending={pending} turnId={turn_id} sessionId={sessionId}
        submitted={answered.has(turn_id)} onAccepted={() => onAccepted(turn_id)}
        onDone={onDone} onOpenComputer={onOpenComputer} />
    </div>)}
  </section>
}
