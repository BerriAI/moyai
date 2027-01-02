import { randomUUID, timingSafeEqual } from "node:crypto"
import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk/unstable"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import type { ActivityTracker } from "./activity.js"
import type { TurnSteering } from "./steering.js"
import type { TurnStream } from "./turn-stream.js"

export interface AcpPeerBinding {
  sessionId: string
  writerEpoch: number
  token: string
  harnessId: string
  nativeSessionId: string | null
  activeRunId: string | null
}

const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.record(z.unknown()).optional(),
})

const SteerParamsSchema = z.object({
  text: z.string().trim().min(1),
  operationKey: z.string().trim().min(1).max(256).optional(),
})

function validBearer(expected: string, authorization: string | undefined): boolean {
  if (!authorization) return false
  const expectedHeader = Buffer.from(`Bearer ${expected}`)
  const supplied = Buffer.from(authorization)
  return expectedHeader.length === supplied.length && timingSafeEqual(expectedHeader, supplied)
}

function rpcResult(id: string | number | null | undefined, result: unknown) {
  return { jsonrpc: "2.0" as const, id: id ?? null, result }
}

function rpcError(id: string | number | null | undefined, code: number, message: string) {
  return { jsonrpc: "2.0" as const, id: id ?? null, error: { code, message } }
}

export function registerAcpServer(
  app: FastifyInstance,
  deps: {
    activity: ActivityTracker
    currentTurn: () => TurnStream | undefined
    currentSteering: () => TurnSteering | undefined
  },
) {
  let binding: AcpPeerBinding | undefined
  const recordedOperations = new Set<string>()

  const authorize = (request: FastifyRequest, reply: FastifyReply): AcpPeerBinding | undefined => {
    if (!binding) {
      void reply.code(403).send({ error: "No session bound to this sandbox ACP adapter." })
      return undefined
    }
    const state = deps.activity.getActivity()
    if (state.sessionId !== binding.sessionId || state.writerEpoch !== binding.writerEpoch) {
      void reply.code(409).send({ error: "Sandbox session binding changed." })
      return undefined
    }
    if (!validBearer(binding.token, request.headers.authorization)) {
      void reply.code(401).send({ error: "Invalid ACP peer token." })
      return undefined
    }
    return binding
  }

  app.post("/acp", { config: { ownToken: true } }, async (request, reply) => {
    const active = authorize(request, reply)
    if (!active) return
    const parsed = JsonRpcRequestSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send(rpcError(null, -32600, "Invalid JSON-RPC 2.0 request."))
    }
    const { id, method, params } = parsed.data
    const state = deps.activity.getActivity()
    const steering = deps.currentSteering()
    const hasActiveTurn = Boolean(active.activeRunId && state.activeTurns > 0)

    if (method === "initialize") {
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: "moyai-sandbox-acp", version: "1.0.0" },
        capabilities: {
          status: true,
          steer: true,
          cancel: true,
          events: true,
        },
        session: {
          sessionId: active.sessionId,
          writerEpoch: active.writerEpoch,
          harnessId: active.harnessId,
          nativeSessionId: active.nativeSessionId,
          activeRunId: hasActiveTurn ? active.activeRunId : null,
          status: hasActiveTurn ? "running" : "idle",
        },
      })
    }

    if (method === "session/status") {
      return rpcResult(id, {
        sessionId: active.sessionId,
        writerEpoch: active.writerEpoch,
        harnessId: active.harnessId,
        nativeSessionId: active.nativeSessionId,
        activeRunId: hasActiveTurn ? active.activeRunId : null,
        activeTurns: state.activeTurns,
        backgroundProcesses: state.backgroundProcesses,
        canSteer: Boolean(hasActiveTurn && steering && steering.turn.runId === active.activeRunId),
      })
    }

    if (method === "session/steer" || method === "session/prompt") {
      const steerInput = SteerParamsSchema.safeParse(params ?? {})
      if (!steerInput.success) {
        return reply.code(400).send(rpcError(id, -32602, "Expected params.text (non-empty string)."))
      }
      if (!hasActiveTurn || !active.activeRunId || !steering || steering.turn.runId !== active.activeRunId) {
        return rpcError(
          id,
          -32002,
          "No active steerable turn on this sandbox. Use orchestration send_message to start a new turn.",
        )
      }
      const turn = deps.currentTurn()
      const targetRunId = active.activeRunId
      const opKey = steerInput.data.operationKey ?? `acp-${randomUUID()}`
      const outcome = await steering.submit(
        opKey,
        steerInput.data.text,
      )
      if (
        outcome === "injected"
        && !recordedOperations.has(opKey)
        && turn
        && turn.runId === targetRunId
        && !turn.isFinished()
      ) {
        recordedOperations.add(opKey)
        turn.emit({ type: "peer_direction", operationKey: opKey, text: steerInput.data.text }, [])
      }
      return rpcResult(id, {
        outcome,
        runId: targetRunId,
        sessionId: active.sessionId,
      })
    }

    if (method === "session/cancel") {
      const cancelled = hasActiveTurn && active.activeRunId
        ? deps.activity.interruptRun(active.activeRunId)
        : false
      return rpcResult(id, {
        cancelled,
        runId: active.activeRunId,
        sessionId: active.sessionId,
      })
    }

    return rpcError(id, -32601, `Method not found: ${method}`)
  })

  app.get("/acp/events", { config: { ownToken: true } }, async (request, reply) => {
    const active = authorize(request, reply)
    if (!active) return
    const stream = deps.currentTurn()
    if (!stream || stream.sessionId !== active.sessionId || stream.epoch !== active.writerEpoch) {
      return reply.code(404).send({ error: "No active turn stream for this session." })
    }
    const query = request.query as { after?: string }
    const headerAfter = request.headers["last-event-id"]
    const rawAfter = query.after ?? (typeof headerAfter === "string" ? headerAfter : "0")
    const after = Number.isFinite(Number(rawAfter)) ? Math.max(0, Math.floor(Number(rawAfter))) : 0
    stream.attachObserver(reply.raw, after)
    reply.hijack()
  })

  return {
    bind(next: AcpPeerBinding) {
      if (!binding || binding.sessionId !== next.sessionId || binding.writerEpoch !== next.writerEpoch) {
        recordedOperations.clear()
      }
      binding = { ...next }
    },
    finishRun(runId: string) {
      if (binding && binding.activeRunId === runId) {
        binding = undefined
        recordedOperations.clear()
      }
    },
    clear() {
      binding = undefined
      recordedOperations.clear()
    },
  }
}
