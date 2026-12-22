import { createPrivateKey } from "node:crypto"
import { RUNNER_SANDBOX_ID_HEADER, type RunnerActivity } from "@moyai/shared"
import { injectTraceHeaders } from "../telemetry.js"

export class StaleSandboxError extends Error {
  constructor(readonly sandboxId: string, detail: string) {
    super(`Sandbox ${sandboxId} is no longer usable: ${detail}`)
    this.name = "StaleSandboxError"
  }
}

export class StaleRunnerIdentity extends StaleSandboxError {}

export class SandboxNotReady extends Error {}

export function bindSigningKey(pem?: string) {
  if (!pem) return
  const key = createPrivateKey(pem)
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Runner bind key must be Ed25519")
  return key
}

export async function checkRunnerActivity(endpoint: string, headers?: Record<string, string>, signal?: AbortSignal): Promise<RunnerActivity> {
  const timeout = AbortSignal.timeout(3000)
  const res = await fetch(`${endpoint}/activity`, {
    headers: injectTraceHeaders(headers),
    redirect: "error",
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  })
  const sandboxId = headers?.[RUNNER_SANDBOX_ID_HEADER]
  if (res.status === 409 && sandboxId) {
    await res.body?.cancel()
    throw new StaleRunnerIdentity(sandboxId, "its endpoint refused the sandbox identity")
  }
  if (!res.ok) throw new Error(`Activity probe failed (${res.status})`)
  return (await res.json()) as RunnerActivity
}
