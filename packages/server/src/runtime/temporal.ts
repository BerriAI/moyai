import { fileURLToPath } from "node:url"
import { ApplicationFailure, Context } from "@temporalio/activity"
import { Client, defaultPayloadConverter, WorkflowNotFoundError } from "@temporalio/client"
import { NativeConnection, Worker } from "@temporalio/worker"
import type { AppConfig } from "../config.js"
import type { PostgresStore, SessionCommand } from "../db/store.js"
import { RunnerDisconnected, WarmCapacityWait, type SessionOrchestrator } from "./lifecycle.js"
import type { AutomationScheduler } from "../routes/automations.js"
import { waitForReadyReserve, type SandboxProvider } from "./opensandbox.js"
import { startScheduleRelay } from "./schedules.js"
import { startOutbox, startTurnReconciliation } from "./outbox.js"
import { startWorkflowReconciliation } from "./workflow-reconciliation.js"
import { sessionCommand, sessionWorkflow } from "./session-workflow.js"

async function disposeUnstartedWorker(worker: Worker) {
  // Temporal only releases the native worker and workflow isolates through run().
  const running = worker.run()
  if (worker.getState() === "RUNNING") worker.shutdown()
  await running
}

export async function startSessionWorker(
  config: AppConfig, store: PostgresStore, sessions: SessionOrchestrator, scheduler: AutomationScheduler,
  sandboxes: SandboxProvider, signal: AbortSignal,
) {
  if (signal.aborted) return
  const connection = await NativeConnection.connect({ address: config.temporalAddress })
  if (signal.aborted) {
    await connection.close()
    return
  }
  const namespace = config.temporalNamespace
  const taskQueue = config.temporalTaskQueue
  const client = new Client({ connection, namespace })
  const worker = await Worker.create({
    connection, namespace, taskQueue,
    // Bundling workflow code webpacks it on every worker start; a prebuilt bundle
    // lets multi-replica deployments (and test fixtures) pay that cost once.
    ...(config.temporalWorkflowBundle
      ? { workflowBundle: { codePath: config.temporalWorkflowBundle } }
      : { workflowsPath: fileURLToPath(new URL(`./session-workflow.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url)) }),
    // The SDK throttles outgoing heartbeats to 0.8 x the activity's heartbeat timeout
    // (12s for executeTurn), so one delayed RPC on a loaded host reads as a lost worker
    // and silently restarts the turn. Send the 3-second heartbeats as recorded.
    maxHeartbeatThrottleInterval: "3 seconds",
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
          // Activity failures become workflow history. Keep provider errors in Commit.
          if (error instanceof RunnerDisconnected) {
            throw ApplicationFailure.retryable(error.message, "RunnerDisconnected", error.workerId)
          }
          if (error instanceof WarmCapacityWait) {
            throw ApplicationFailure.retryable(error.message, "WarmCapacityWait")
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
      async failInterruptedTurn(command: SessionCommand, timedOut: boolean) {
        try {
          await sessions.failInterruptedTurn(command, timedOut)
        } catch {
          throw new Error("Could not record turn activity interruption")
        }
      },
      async deliverControl(command: SessionCommand) {
        try {
          return await sessions.deliverControl(command)
        } catch {
          throw new Error("Runner control delivery interrupted")
        }
      },
    },
  }).catch(async error => {
    await connection.close()
    throw error
  })
  if (signal.aborted) {
    try {
      await disposeUnstartedWorker(worker)
    } finally {
      await connection.close()
    }
    return
  }
  // Gate turn consumption on this generation's verified ready reserve so a
  // new deployment never picks up turns it could only serve by waiting or
  // creating per turn. Enqueueing (outbox, schedules) starts right away; the
  // previous generation's workers keep executing until this gate opens.
  const gate = new AbortController()
  const gated = waitForReadyReserve(sandboxes, gate.signal)
  const running = gated.then(ready => (ready && !gate.signal.aborted ? worker.run() : undefined))
  const stopSchedules = startScheduleRelay(client, taskQueue, store)
  // Let the pod supervisor replace a dead poller instead of accepting stranded turns.
  running.catch(() => {
    if (gate.signal.aborted) return
    console.error("Temporal session worker stopped unexpectedly")
    process.exitCode = 1
    process.kill(process.pid, "SIGTERM")
  })

  const stopOutbox = startOutbox(store, async (command, allowWorkflowStart, seq) => {
    // The high-level client generates a fresh request ID on every call.
    // Keep it stable across a lost response or crash before DB acknowledgement.
    const signal = {
      namespace, identity: client.workflow.options.identity,
      requestId: command.id,
      signalName: sessionCommand.name,
    }
    const input = { payloads: [defaultPayloadConverter.toPayload(command)] }
    if (config.temporalCommandSequenceEnabled) input.payloads.push(defaultPayloadConverter.toPayload(seq))
    return connection.withDeadline(Date.now() + 3000, async () => {
      if (!allowWorkflowStart) {
        const { runId } = await client.workflow.getHandle(command.sessionId).describe()
        await client.workflowService.signalWorkflowExecution({
          ...signal, workflowExecution: { workflowId: command.sessionId, runId }, input,
        })
        return runId
      }
      const response = await client.workflowService.signalWithStartWorkflowExecution({
        ...signal,
        workflowId: command.sessionId,
        workflowType: { name: sessionWorkflow.name },
        taskQueue: { name: taskQueue },
        signalInput: input,
      })
      return response.runId ?? undefined
    })
  })
  const stopReconciliation = startWorkflowReconciliation(
    store, sessions, client, fn => connection.withDeadline(Date.now() + 3_000, fn),
  )
  const stopTurnReconciliation = startTurnReconciliation(store, async workflowId => {
    try {
      const execution = await connection.withDeadline(Date.now() + 3000, () => client.workflow.getHandle(workflowId).describe())
      return execution.status.name !== "RUNNING"
    } catch (error) {
      if (error instanceof WorkflowNotFoundError) return true
      throw error
    }
  })
  return async () => {
    gate.abort()
    const pending = stopOutbox()
    // The run() continuation is attached to the gate first, so after this await
    // the worker has either started (and reports RUNNING) or never will.
    await gated.catch(() => {})
    const state = worker.getState()
    if (state === "RUNNING") worker.shutdown()
    const stopping = state === "INITIALIZED" ? disposeUnstartedWorker(worker) : running
    await Promise.allSettled([pending, stopping, stopSchedules(), stopReconciliation(), stopTurnReconciliation()])
    await connection.close()
  }
}
