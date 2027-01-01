import { createHash, timingSafeEqual } from "node:crypto"
import { RunnerSteerRequestSchema, type RunnerTurnRequest, type SteeringOutcome } from "@moyai/shared"
import type { InputImage, PrepareInputs } from "./attachments.js"
import type { FastifyInstance } from "fastify"

type Turn = Pick<RunnerTurnRequest, "runId" | "sessionId" | "writerEpoch" | "steeringKey">
type Inject = (text: string, images?: InputImage[]) => Promise<{ outcome: string }>

// Keep receipts until the next turn. A retry after a lost HTTP response can
// find its outcome even when the adapter has already finished the prompt.
export class TurnSteering {
  private receipts = new Map<string, { digest: string; result: Promise<SteeringOutcome> }>()
  private inject?: Inject
  private ended = false
  private readonly closing = new AbortController()
  private readonly transfers = new Set<ReturnType<PrepareInputs>>()

  constructor(readonly turn: Turn, private prepare?: PrepareInputs, private onInjected?: () => void) {}

  connect(inject: Inject) {
    this.inject = inject
  }

  async disconnect() {
    if (this.ended) return
    this.ended = true
    this.inject = undefined
    // A checkpoint can start as soon as we return. Drain workspace writes
    // independently of the grace period for adapter responses.
    this.closing.abort()
    await Promise.allSettled(this.transfers)
    if (!this.receipts.size) return
    // The prompt response can precede a steering response on the same
    // stream. Give those requests a chance to settle before closing ACP.
    // A broken adapter must not hold up the completed turn indefinitely.
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        Promise.all([...this.receipts.values()].map(receipt => receipt.result)),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 2000) }),
      ])
    } finally { clearTimeout(timer) }
  }

  submit(id: string, text: string, inputs?: RunnerTurnRequest["inputFiles"]): Promise<SteeringOutcome> {
    const digest = createHash("sha256").update(inputs ? JSON.stringify([text, inputs]) : text).digest("hex")
    const previous = this.receipts.get(id)
    if (previous) return previous.digest === digest ? previous.result : Promise.resolve("uncertain")
    if (this.ended) return Promise.resolve("promptRequired")
    // An unsteerable adapter can still be actively working.
    if (!this.inject) return Promise.resolve("pending")
    const deliver = async () => {
      let images: InputImage[] | undefined
      if (inputs && this.prepare) {
        const transfer = this.prepare(text, inputs, this.closing.signal)
        this.transfers.add(transfer)
        try {
          const prepared = await transfer
          text = prepared.prompt
          images = prepared.inputImages
        } catch {
          // Nothing reached ACP yet, so the host can safely replay the prompt.
          return { outcome: "promptRequired" }
        } finally { this.transfers.delete(transfer) }
      }
      if (!this.inject || this.ended) return { outcome: "promptRequired" }
      return this.inject(text, images)
    }
    const result = deliver().then<SteeringOutcome>(({ outcome }) => {
      // A reply can outlast disconnect's grace period, when the next turn may be running.
      if (outcome === "injected" && !this.ended) this.onInjected?.()
      return outcome === "injected" || outcome === "promptRequired" ? outcome : "uncertain"
    }).catch(() => "uncertain" as const)
    this.receipts.set(id, { digest, result })
    return result
  }
}

export function registerSteering(app: FastifyInstance, current: () => TurnSteering | undefined) {
  app.post("/turns/:runId/steer", async (request, reply) => {
    const { runId } = request.params as { runId: string }
    const steering = current()
    const key = steering?.turn.steeringKey
    const credential = request.headers["x-moyai-steering"]
    if (!steering || steering.turn.runId !== runId || !key || typeof credential !== "string"
      || Buffer.byteLength(key) !== Buffer.byteLength(credential)
      || !timingSafeEqual(Buffer.from(key), Buffer.from(credential))) return reply.status(403).send()
    const parsed = RunnerSteerRequestSchema.safeParse(request.body)
    if (!parsed.success) return reply.status(400).send()
    const { sessionId, writerEpoch, operationKey, text } = parsed.data
    if (steering.turn.sessionId !== sessionId || steering.turn.writerEpoch !== writerEpoch) return reply.status(409).send()
    return { outcome: await steering.submit(operationKey, text, parsed.data.inputFiles) }
  })
}
