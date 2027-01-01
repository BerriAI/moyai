import { createHash } from "node:crypto"
import { INPUT_TRANSFER_TIMEOUT_MS, SteeringOutcome, type Session } from "@moyai/shared"
import { firstTaskMessageKey } from "./tasks.js"
import { BotPolicy } from "./bot-policy.js"
import type { Store } from "../db/store.js"
import { workspaceInputs, type SecretBox } from "../workspace/messages.js"
import type { RunnerEndpoint } from "./opensandbox.js"
import { steerable, type TurnHooks } from "./turn-hooks.js"

export interface Direction {
  userAuthored?: boolean
  initiatorUserId?: string | null
  userId: string
  teamId: string | null
  sessionId: string
  operationKey: string
  prompt: string
  message: { text: string; source?: Record<string, string>; files?: { id: string; name?: string }[] }
  /** Web follow-ups may steer turns without a workspace source. */
  webFollowup?: boolean
  /** Runs with a web follow-up's event. A workspace turn's own watch already covers its corrections. */
  onQueued?(store: Store, runId: string, cursor: number): Promise<void>
  expectedRunId?: string
  /** before("turn") hooks the message must pass unchanged to be steered, as it would if it were queued. */
  turnHooks?: TurnHooks
  /** Limit the running turn's tools before its harness can act on new input. */
  beforeSubmit?(runId: string): Promise<() => Promise<void>>
}

type Attempt = { runId: string; digest: string; inFlight?: number; uncertain?: boolean }
const attemptPrefix = (sessionId: string) => `steer:${sessionId}:`
export const steeringOperationId = (sessionId: string, operationKey: string) =>
  attemptPrefix(sessionId) + createHash("sha256").update(operationKey).digest("hex")

// Submission records an attempt before contacting the runner. Acceptance
// commits the new user message and clears the attempt in one transaction.
export async function steeringPending(store: Store, box: SecretBox, sessionId: string, runId: string) {
  const attempts = await store.listGatewayGrants(attemptPrefix(sessionId))
  return attempts.some(({ key, encrypted }) => {
    const attempt = box.open<Attempt>(key, encrypted)
    return !attempt || attempt.runId === runId
  })
}

// A timed-out POST might already have changed the active prompt. Pin any
// retry to that runner turn until it confirms whether input was accepted.
export async function steer(
  store: Store, box: SecretBox, input: Direction,
  connect: (session: Session, runId: string) => Promise<RunnerEndpoint | undefined>,
  notify: () => void,
): Promise<SteeringOutcome> {
  const { sessionId, operationKey, message, prompt } = input
  const session = await store.getSession(sessionId)
  if (!session || session.userId !== input.userId) return "uncertain"
  const hash = (value: string) => createHash("sha256").update(value).digest("hex")
  const id = steeringOperationId(sessionId, operationKey)
  const previous = box.open<Attempt>(id, await store.getGatewayGrant(id))
  if (await store.hasWebhookDelivery(id)) return "injected"
  if (session.teamId !== input.teamId || session.status === "archived" || session.automationId
    || ((session.botId || session.isBotChat || session.taskKey) && (!input.webFollowup || !(await BotPolicy.load(store, session))?.isPrivateChat))) return input.webFollowup && !previous ? "pending" : "uncertain"
  const turn = await store.openTurn(sessionId)
  const active = turn?.run
  if (previous && previous.runId !== active?.id) return "uncertain"
  if (!active) return session.status === "allocating" ? "pending" : "promptRequired"
  // A delegated bot task records its creator for owner-checked grants only;
  // that creator is not a live human principal who may steer the run.
  if (!input.initiatorUserId || active.initiatorUserId !== input.initiatorUserId
    || active.initiatorSource === "delegation") return previous ? "uncertain" : "promptRequired"
  if (active.status !== "running" || (input.expectedRunId && active.id !== input.expectedRunId)) {
    return previous ? "uncertain" : "pending"
  }
  if (input.webFollowup) {
    if (turn?.source) return previous ? "uncertain" : "pending"
  } else {
    const origin = turn?.source as Record<string, unknown> | undefined
    if (!origin || origin.kind !== message.source?.kind || origin.linkId !== message.source?.linkId
      || origin.channel !== message.source?.channel || origin.threadTs !== message.source?.threadTs) return "pending"
  }
  if (!session.sandboxId || !session.sandboxEndpoint || session.sandboxId !== active.sandboxId
    || session.writerEpoch !== active.writerEpoch) return "pending"
  const target = await connect(session, active.id).catch(error => {
    if (!input.webFollowup) throw error
    return undefined
  })
  if (!target) return previous ? "uncertain" : "pending"
  const followup = { prompt, source: input.webFollowup ? "web" : message.source?.kind ?? "system", userId: input.initiatorUserId }
  if (!await steerable(input.turnHooks, active, followup)) return previous ? "uncertain" : "pending"
  const inputFiles = message.source ? workspaceInputs(message.source, box) : undefined
  const attempt = { runId: active.id, digest: hash(inputFiles ? JSON.stringify([prompt, inputFiles]) : prompt) }
  let admitted = false
  let alreadyInjected = false
  let alreadyQueued = false
  let retry = !!previous
  await store.updateGatewayGrant(id, async (raw, tx) => {
    if (input.webFollowup) {
      alreadyInjected = await tx.hasWebhookDelivery(id)
      alreadyQueued = Boolean(await tx.findRunByOperationKey(sessionId, operationKey))
      if (!alreadyQueued && session.botId && session.taskKey) {
        const first = active.operationKey === session.taskKey ? active : await tx.findRunByOperationKey(session.id, session.taskKey)
        alreadyQueued = !!first && await firstTaskMessageKey(tx, first) === operationKey
      }
      if (alreadyInjected || alreadyQueued) return raw
    }
    const prior = box.open<Attempt>(id, raw)
    if (raw && (prior?.runId !== active.id || prior.digest !== attempt.digest)) return raw
    retry ||= !!raw
    admitted = true
    if (input.webFollowup) {
      const inFlight = prior?.inFlight ?? 0
      return box.seal(id, { ...attempt, inFlight: inFlight + 1, uncertain: prior?.uncertain })
    }
    return raw ?? box.seal(id, attempt)
  })
  if (alreadyInjected) return "injected"
  if (alreadyQueued) return "pending"
  if (!admitted) return "uncertain"
  const release = await input.beforeSubmit?.(active.id)
  const submit = async (): Promise<SteeringOutcome> => {
    const response = await fetch(`${target.endpoint}/turns/${active.id}/steer`, {
      method: "POST", headers: { ...target.headers, "content-type": "application/json" },
      body: JSON.stringify({ operationKey, sessionId, writerEpoch: session.writerEpoch, text: prompt, inputFiles }),
      redirect: "error", signal: AbortSignal.timeout(10_000 + (inputFiles ? INPUT_TRANSFER_TIMEOUT_MS : 0)),
    })
    if (!response.ok) {
      await response.body?.cancel()
      if (!retry && response.status === 404) return "promptRequired"
      if (!retry && response.status === 403) return "pending"
      return "uncertain"
    }
    const result = await response.json() as { outcome?: unknown }
    return SteeringOutcome.parse(result.outcome)
  }
  const outcome = await submit().catch(() => {
    retry = true
    return submit().catch(() => "uncertain" as const)
  })
  if (outcome === "uncertain" && !input.webFollowup) return outcome
  if (outcome !== "injected" && outcome !== "uncertain") await release?.()
  await store.updateGatewayGrant(id, async (raw, tx) => {
    if (outcome === "injected" && await tx.recordWebhookDelivery(id, "steering")) {
      // Keep the exact accepted input (including attachment references) with
      // the event across harness switches. Only the authored text is public.
      const event = await tx.appendEvent(sessionId, active.id, "user_message", {
        text: message.text,
        ...(message.source && { source: message.source }),
        ...(message.files && { files: message.files }),
        userId: input.userId,
        steered: box.seal("steer:prompt", { prompt }),
      }, { userAuthored: input.userAuthored })
      if (input.webFollowup) await input.onQueued?.(tx, active.id, event.seq)
    }
    const prior = box.open<Attempt>(id, raw)
    if (prior?.runId !== active.id) return raw
    if (input.webFollowup && outcome !== "injected") {
      const inFlight = (prior.inFlight ?? 1) - 1
      const uncertain = prior.uncertain || outcome === "uncertain"
      if (inFlight || uncertain) return box.seal(id, { ...attempt, inFlight, uncertain })
    }
    return null
  })
  if (outcome === "injected") notify()
  // The adapter can finish just before the host commits its terminal event.
  // Only a fresh lookup with no active run can admit a separate prompt.
  return outcome === "promptRequired" ? "pending" : outcome
}
