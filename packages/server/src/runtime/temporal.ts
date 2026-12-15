import { fileURLToPath } from "node:url"
import { ApplicationFailure, Context } from "@temporalio/activity"
import { Client } from "@temporalio/client"
import { NativeConnection, Worker } from "@temporalio/worker"
import type { AppConfig } from "../config.js"
import type { PostgresStore, SessionCommand } from "../db/store.js"
import { RunnerDisconnected, type SessionOrchestrator } from "./lifecycle.js"
import type { AutomationScheduler } from "../routes/automations.js"
import { startScheduleRelay } from "./schedules.js"
import { sessionCommand, sessionWorkflow } from "./session-workflow.js"

export async function startSessionWorker(config: AppConfig, store: PostgresStore, sessions: SessionOrchestrator, scheduler: AutomationScheduler) {
  const connection = await NativeConnection.connect({ address: config.temporalAddress })
  const namespace = config.temporalNamespace
  const taskQueue = config.temporalTaskQueue
  const client = new Client({ connection, namespace })
  const worker = await Worker.create({
    connection, namespace, taskQueue,
    workflowsPath: fileURLToPath(new URL(`./session-workflow.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url)),
    activities: {
      async triggerAutomation(id: string, revision: string, occurrence: string, scheduledAt: string) {
        try {
          await scheduler.fire(id, revision, occurrence, new Date(scheduledAt))
        } catch {
          throw new Error("Automation admission interrupted")
        }
      },
      async executeTurn(command: SessionCommand) {
        const context = Context.current()
        const timer = setInterval(() => context.heartbeat(), 3000)
        try {
          await sessions.recoverTurn(command, context.cancellationSignal)
        } catch (error) {
          // Activity failures become workflow history. Keep provider errors in Moyai.
          if (error instanceof RunnerDisconnected) {
            throw ApplicationFailure.retryable(error.message, "RunnerDisconnected", error.workerId)
          }
          throw ApplicationFailure.retryable("Session activity interrupted", "SessionActivityInterrupted")
        } finally {
          clearInterval(timer)
        }
      },
      async failDisconnectedTurn(command: SessionCommand, workerId: string) {
        try {
          await sessions.failDisconnectedTurn(command, workerId)
        } catch {
          throw new Error("Could not record runner disconnection")
        }
      },
      async deliverControl(command: SessionCommand) {
        try {
          await sessions.deliverControl(command)
        } catch {
          throw new Error("Runner control delivery interrupted")
        }
      },
    },
  })
  const running = worker.run()
  const stopSchedules = startScheduleRelay(client, taskQueue, store)
  // Let the pod supervisor replace a dead poller instead of accepting stranded turns.
  running.catch(() => {
    console.error("Temporal session worker stopped unexpectedly")
    process.exitCode = 1
    process.kill(process.pid, "SIGTERM")
  })

  async function relay() {
    const commands = await store.pendingCommands()
    await Promise.all(commands.map(async command => {
      await client.workflow.signalWithStart(sessionWorkflow, {
        workflowId: command.sessionId, taskQueue, args: [],
        signal: sessionCommand, signalArgs: [command],
      })
      await store.markDelivered(command.id)
    }))
  }
  let pending: Promise<void> | undefined
  function tick() {
    if (pending) return
    pending = relay().catch(() => console.warn("Moyai will retry pending session commands"))
      .finally(() => { pending = undefined })
  }
  tick()
  const timer = setInterval(tick, 500)
  return async () => {
    clearInterval(timer)
    if (worker.getState() === "RUNNING") worker.shutdown()
    await Promise.allSettled([pending, running, stopSchedules()])
    await connection.close()
  }
}
