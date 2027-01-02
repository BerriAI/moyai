import { setTimeout as delay } from "node:timers/promises"
import { AsyncLocalStorage } from "node:async_hooks"
import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, type KeyObject } from "node:crypto"
import {
  ConnectionConfig,
  DefaultAdapterFactory,
  Sandbox,
  SandboxManager,
  SandboxApiException,
  type NetworkPolicy,
  type SandboxInfo,
} from "@alibaba-group/opensandbox"
import type { Blueprint, RunnerActivity, RuntimeProfile, SandboxPoolsConfig } from "@moyai/shared"
import { RUNNER_RESET_TTL_MS, RUNNER_SANDBOX_ID_HEADER, RunnerResetSchema, type RunnerReset } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { EffectiveRuntimeSettings, RuntimeSettings } from "./runtime-settings.js"
import { emptySandboxPoolsConfig, resolveSandboxBlueprint } from "./sandbox-pools.js"
import { clearSandboxTransportError, getMoyaiMetrics, injectTraceHeaders, recordSandboxTransportError, withSpan } from "../telemetry.js"
import { LocalWarmSlots, type WarmSlot, type WarmSlots } from "./warm-slots.js"
import { allowedCheckpointOrigins } from "./storage.js"

const CREATE_ID_LABEL = "moyai.create-id"
const MAX_WARM_ATTACH_ATTEMPTS = 3
const WARM_ATTACH_TIMEOUT_MS = 10_000
const TRANSITIONAL_SANDBOX_STATES = new Set(["Creating", "Pending", "Resuming", "Pausing", "Stopping"])
const UNUSABLE_SANDBOX_STATES = new Set(["Failed", "Error", "Deleting", "Deleted", "Terminated", "Paused"])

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

function isConnectionRefused(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if ("code" in error && error.code === "ECONNREFUSED") return true
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(isConnectionRefused)
  return isConnectionRefused(error.cause)
}

function isTransient(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error instanceof SandboxApiException && error.statusCode) {
    return error.statusCode === 502 || error.statusCode === 503
  }
  if (error.name === "TimeoutError" || error.message === "fetch failed" ||
    error.message.startsWith("Redirect chain timed out") ||
    ("code" in error && ["ECONNREFUSED", "ECONNRESET", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"].includes(String(error.code)))) return true
  return isTransient(error.cause)
}

const quotaMessage = /exceeded quota|quota exceeded|resourcequota/i

const oomStatus = /\boom[\s_-]?kill(?:ed|er)?\b|\bout of memory\b/i
const memoryLimitMetadata = "moyai.memory-limit"
const ephemeralStorageResource = "ephemeral-storage"

export interface SandboxFailureDiagnosis {
  kind: "oom"
  memoryLimit?: string
}

class SandboxQuotaRejected extends Error {}

function refillError(error: unknown) {
  if (error instanceof SandboxQuotaRejected || (error instanceof SandboxApiException &&
    quotaMessage.test(`${error.error.code} ${error.message}`))) return "quota_rejected"
  if (error instanceof Error && error.name === "TimeoutError") return "readiness_timeout"
  return "prepare_failed"
}

function backoff(attempt: number, signal: AbortSignal) {
  const cap = Math.min(2000, 200 * 2 ** Math.min(attempt, 4))
  return delay(cap / 2 + Math.random() * cap / 2, undefined, { signal })
}

// The settled operation keeps running after an abort; callers must tolerate it completing later.
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

async function retryTransient<T>(
  operation: () => Promise<T>, signal: AbortSignal, retry = isTransient, clearOnSuccess = true,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    try {
      const result = await operation()
      if (clearOnSuccess) clearSandboxTransportError()
      return result
    } catch (error) {
      recordSandboxTransportError(error)
      if (signal.aborted || !retry(error)) throw error
      await backoff(attempt, signal)
    }
  }
}

type WarmCreateAttempt = { id: string; sandboxId?: string }

class TracedSandboxFactory extends DefaultAdapterFactory {
  readonly rejectedCreates = new WeakSet<SandboxApiException>()
  readonly budget = new AsyncLocalStorage<AbortSignal>()
  readonly warmCreate = new AsyncLocalStorage<WarmCreateAttempt>()

  constructor(private readonly inspectQuota: boolean) { super() }

  override createLifecycleStack(options: Parameters<DefaultAdapterFactory["createLifecycleStack"]>[0]) {
    const config = options.connectionConfig
    const transport = config.fetch
    const createUrl = `${options.lifecycleBaseUrl}/sandboxes`
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : undefined
      const method = init?.method ?? request?.method
      const url = request?.url ?? String(input)
      const budget = this.budget.getStore()
      if (!budget || method === "DELETE") return transport(input, init)
      const requestSignal = init?.signal ?? request?.signal
      const signal = requestSignal ? AbortSignal.any([requestSignal, budget]) : budget
      if (method === "POST" && url === createUrl) {
        // Only replay a refused connection to the original destination. A
        // redirect, reset, or gateway error can leave the first POST committed.
        return retryTransient(async () => {
          const response = await transport(request?.clone() ?? input, { ...init, signal, redirect: "manual" })
          if (response.status >= 300 && response.status < 400) {
            await response.body?.cancel()
            throw new Error("OpenSandbox create redirects are not supported")
          }
          return response
        }, signal, isConnectionRefused)
      }
      return transport(input, { ...init, signal })
    }
    const stack = super.createLifecycleStack({
      ...options,
      connectionConfig: Object.create(config, { fetch: { value: fetch } }) as ConnectionConfig,
    })
    const getEndpoint = stack.sandboxes.getSandboxEndpoint.bind(stack.sandboxes)
    stack.sandboxes.getSandboxEndpoint = (id, port, proxy, signal) => {
      const budget = this.budget.getStore()
      const call = async () => {
        try {
          return await getEndpoint(id, port, proxy, signal)
        } catch (error) {
          if (this.inspectQuota && error instanceof SandboxApiException &&
            error.error.code === "KUBERNETES::POD_IP_NOT_AVAILABLE") {
            const info = await stack.sandboxes.getSandbox(id).catch(() => undefined)
            if (info && quotaMessage.test(`${info.status.reason ?? ""} ${info.status.message ?? ""}`)) {
              throw new SandboxQuotaRejected("OpenSandbox namespace quota rejected the sandbox")
            }
          }
          throw error
        }
      }
      return budget ? retryTransient(call, budget, error => isTransient(error) ||
        (error instanceof SandboxApiException && error.statusCode === 404 &&
          error.error.code === "KUBERNETES::POD_IP_NOT_AVAILABLE")) : call()
    }
    const create = stack.sandboxes.createSandbox.bind(stack.sandboxes)
    stack.sandboxes.createSandbox = (request, signal) =>
      withSpan("moyai.sandbox.control_plane_create", {}, async () => {
        const attempt = this.warmCreate.getStore()
        const createId = attempt?.id ?? randomUUID()
        const metadata = { [CREATE_ID_LABEL]: createId }
        const accepted = <T extends { id: string }>(sandbox: T) => {
          if (attempt) attempt.sandboxId = sandbox.id
          return sandbox
        }
        try {
          return accepted(await create({ ...request, metadata: { ...request.metadata, ...metadata } }, signal))
        } catch (error) {
          if (error instanceof SandboxApiException && [400, 401, 403, 422, 429].includes(error.statusCode ?? 0)) {
            this.rejectedCreates.add(error)
          }
          const budget = this.budget.getStore()
          if (budget && !budget.aborted && isTransient(error) && !isConnectionRefused(error)) {
            try {
              for (let attempt = 0; ; attempt++) {
                const { items } = await retryTransient(
                  () => stack.sandboxes.listSandboxes({ metadata }), budget, isTransient, false,
                )
                budget.throwIfAborted()
                const sandbox = items.find(item => item.metadata?.[CREATE_ID_LABEL] === createId)
                if (sandbox) {
                  clearSandboxTransportError()
                  return accepted(sandbox)
                }
                await backoff(attempt, budget)
              }
            } catch (reconciliationError) {
              recordSandboxTransportError(error)
              budget.throwIfAborted()
              throw reconciliationError
            }
          }
          throw error
        }
      }, { recordSandboxTransportError: true })
    return stack
  }
}

function extractHostTarget(raw?: string): string | undefined {
  if (!raw) return undefined
  try {
    const host = new URL(raw).hostname.replace(/^\[|\]$/g, "")
    return host || undefined
  } catch {
    return undefined
  }
}

export function buildPluginNetworkPolicy(
  blueprint: Blueprint,
  config: Pick<AppConfig, "publicUrl" | "internalUrl" | "litellmApiUrl">,
  checkpointOrigins: readonly string[] = [],
): NetworkPolicy | undefined {
  const network = blueprint.network
  if (!network || network.mode === "default") return undefined
  if (network.mode === "airgapped") {
    return { defaultAction: "deny", egress: [] }
  }
  const targets = new Set<string>()
  for (const url of [config.internalUrl, config.publicUrl, config.litellmApiUrl, ...checkpointOrigins]) {
    const host = extractHostTarget(url)
    if (host) targets.add(host)
  }
  for (const target of network.egressAllowlist) {
    if (target) targets.add(target)
  }
  return {
    defaultAction: "deny",
    egress: [...targets].map(target => ({ action: "allow" as const, target })),
  }
}

function buildPluginExtensions(blueprint: Blueprint): Record<string, string> | undefined {
  const extensions: Record<string, string> = {}
  if (blueprint.imagePullSecret) {
    extensions["moyai.imagePullSecret"] = blueprint.imagePullSecret
  }
  const placement = blueprint.placement
  if (placement?.runtimeClassName) extensions["moyai.runtimeClassName"] = placement.runtimeClassName
  if (placement?.nodePool) extensions["moyai.nodePool"] = placement.nodePool
  if (placement?.nodeSelector && Object.keys(placement.nodeSelector).length > 0) {
    extensions["moyai.nodeSelector"] = JSON.stringify(placement.nodeSelector)
  }
  if (placement?.tolerations && placement.tolerations.length > 0) {
    extensions["moyai.tolerations"] = JSON.stringify(placement.tolerations)
  }
  const security = blueprint.security
  if (security) {
    extensions["moyai.runAsRoot"] = String(security.runAsRoot)
    extensions["moyai.allowPrivilegeEscalation"] = String(security.allowPrivilegeEscalation)
    extensions["moyai.readOnlyRootFilesystem"] = String(security.readOnlyRootFilesystem)
  }
  return Object.keys(extensions).length > 0 ? extensions : undefined
}

type CreationSpec = Awaited<ReturnType<OpenSandboxProvider["creationSpec"]>>
type ReadSandboxPoolsConfig = () => Promise<SandboxPoolsConfig>
type WarmGeneration = { compatibility: string; slots: WarmSlots }

function warmCompatibility(spec: CreationSpec): string {
  return createHash("sha256").update(JSON.stringify(spec)).digest("hex")
}

export interface RunnerEndpoint {
  endpoint: string
  headers?: Record<string, string>
}

// Leave time for the last renewal interval, idle reaping and checkpoint upload.
const leaseMarginSeconds = 180

export function leaseSeconds(blueprint: Blueprint, config: { blueprintIdleTimeouts?: Record<string, number> }) {
  return (config.blueprintIdleTimeouts?.[blueprint.id] ?? blueprint.idleTimeoutSeconds) + leaseMarginSeconds
}

export interface AllocatedSandbox extends RunnerEndpoint {
  sandboxId: string
  fromWarmPool: boolean
  profile: RuntimeProfile
  leaseRenewed?: boolean
}

export interface PoolStatus {
  provider: "opensandbox" | "warm-endpoints"
  profile: RuntimeProfile
  warmAvailable: number
  boundActive: number
  totalCapacity: number
  warmRefillError?: ReturnType<typeof refillError>
}

export interface AllocateOptions {
  /**
   * The caller keeps the turn queued on a durable path and retries. On warm
   * pool overflow the provider then throws WarmPoolExhausted instead of
   * waiting in process or creating a sandbox on the turn's execution path.
   * Explicitly disabled pools, pools that have not started, and blueprints
   * the pool does not warm still fall back to a per-turn create.
   */
  queueOnOverflow?: boolean
}

/** Thrown on warm pool overflow when the caller asked to queue instead of waiting or creating. */
export class WarmPoolExhausted extends Error {
  constructor(readonly reason: string) {
    super("No compatible ready warm sandbox is available. The turn stays queued until the reserve refills.")
  }
}

export interface SandboxProvider {
  warmup?(blueprint: Blueprint): void
  controllerReady?(): Promise<boolean>
  allocate(sessionId: string, blueprint: Blueprint, signal?: AbortSignal, options?: AllocateOptions): Promise<AllocatedSandbox>
  release(sandboxId: string, endpoint?: string, sessionId?: string): Promise<void>
  connect?(sandboxId: string): Promise<RunnerEndpoint>
  renew?(sandboxId: string, seconds: number, signal?: AbortSignal): Promise<void>
  /** Bounded, best-effort control-plane diagnosis of why a sandbox stopped serving its runner. */
  diagnoseFailure?(sandboxId: string, signal?: AbortSignal): Promise<SandboxFailureDiagnosis | undefined>
  checkActivity(endpoint: string, headers?: Record<string, string>): Promise<RunnerActivity>
  status(): PoolStatus | Promise<PoolStatus>
  close(): Promise<void>
}

export async function waitForSandboxController(provider: SandboxProvider, signal: AbortSignal, pollMs = 1000): Promise<boolean> {
  while (!signal.aborted) {
    try {
      const ready = await abortable(provider.controllerReady?.() ?? Promise.resolve(true), signal)
      if (ready) return !signal.aborted
    } catch {
      // The controller is unavailable; stay gated and poll again.
    }
    await delay(pollMs, undefined, { signal, ref: false }).catch(() => {})
  }
  return false
}

/**
 * Production OpenSandbox provider using the official @alibaba-group/opensandbox SDK.
 * Supports Portable Kubernetes warm Pod pools (default) and Fast Sandbox Firecracker pools.
 */
export class OpenSandboxProvider implements SandboxProvider {
  private connectionConfig: ConnectionConfig
  private readonly manager: SandboxManager
  private readonly adapterFactory: TracedSandboxFactory
  private readonly preparing = new Map<string, Promise<void>>()
  private blueprint?: Blueprint
  private checkpointOrigins?: Promise<string[]>
  private warmGeneration?: WarmGeneration
  private readonly bindPublicKey?: string
  private timer?: ReturnType<typeof setInterval>
  private refillTask?: Promise<void>
  private refillRequested = false
  private retryAt = 0
  private failures = 0
  private failureGeneration = 0
  private controllerReconciled = false
  private lastRefillError?: ReturnType<typeof refillError>
  private closed = false
  private readonly shutdown = new AbortController()
  private warmupBlueprintId?: string
  private readonly unsubscribeRuntime?: () => void

  constructor(
    private readonly config: AppConfig,
    private readonly countBound: () => Promise<number> = async () => 0,
    private readonly slots: WarmSlots = new LocalWarmSlots(),
    private readonly runtimeSettings?: RuntimeSettings,
    private readonly readSandboxPools: ReadSandboxPoolsConfig = async () => emptySandboxPoolsConfig,
  ) {
    this.adapterFactory = new TracedSandboxFactory(Boolean(config.openSandboxReadyReserve))
    const key = bindSigningKey(config.runnerBindPrivateKey)
    this.bindPublicKey = key && createPublicKey(key).export({ type: "spki", format: "pem" }).toString()
    this.connectionConfig = new ConnectionConfig({
      domain: config.openSandboxDomain,
      apiKey: config.openSandboxApiKey,
      protocol: config.openSandboxProtocol,
      requestTimeoutSeconds: Math.max(90, this.readyTimeoutSeconds()),
    })
    this.manager = SandboxManager.create({ connectionConfig: this.connectionConfig, adapterFactory: this.adapterFactory })
    this.unsubscribeRuntime = runtimeSettings?.onChange(effective => this.onRuntimeChange(effective))
  }

  private runtime(): Pick<
    EffectiveRuntimeSettings,
    | "sandboxIdleTimeoutSeconds"
    | "openSandboxWarmPoolMin"
    | "openSandboxWarmPoolMax"
    | "openSandboxWarmPoolMaxConcurrentCreates"
    | "openSandboxWarmPoolOverflow"
    | "openSandboxReadyTimeoutSeconds"
    | "blueprintIdleTimeouts"
  > {
    if (this.runtimeSettings) return this.runtimeSettings.snapshot()
    return {
      sandboxIdleTimeoutSeconds: this.config.sandboxIdleTimeoutSeconds,
      openSandboxWarmPoolMin: this.config.openSandboxWarmPoolMin,
      openSandboxWarmPoolMax: this.config.openSandboxWarmPoolMax,
      openSandboxWarmPoolMaxConcurrentCreates: this.config.openSandboxWarmPoolMaxConcurrentCreates,
      openSandboxWarmPoolOverflow: this.config.openSandboxWarmPoolOverflow,
      openSandboxReadyTimeoutSeconds: this.config.openSandboxReadyTimeoutSeconds,
      blueprintIdleTimeouts: this.config.blueprintIdleTimeouts ?? {},
    }
  }

  private readyTimeoutSeconds(): number {
    return this.runtime().openSandboxReadyTimeoutSeconds
  }

  private warmLifetimeSeconds(blueprint: Blueprint, runtime: Pick<EffectiveRuntimeSettings, "sandboxIdleTimeoutSeconds">): number {
    // Keep warm sandbox startup/lease lifetime separate from session idle timeout:
    // idleTimeoutSeconds=0 means release after turn, not an immediately expired warm pod.
    return blueprint.idleTimeoutSeconds > 60
      ? blueprint.idleTimeoutSeconds
      : Math.max(120, runtime.sandboxIdleTimeoutSeconds)
  }

  private onRuntimeChange(effective: EffectiveRuntimeSettings): void {
    if (this.closed) return
    const nextRequestTimeout = Math.max(90, effective.openSandboxReadyTimeoutSeconds)
    if (nextRequestTimeout !== this.connectionConfig.requestTimeoutSeconds) {
      this.connectionConfig = new ConnectionConfig({
        domain: this.config.openSandboxDomain,
        apiKey: this.config.openSandboxApiKey,
        protocol: this.config.openSandboxProtocol,
        requestTimeoutSeconds: nextRequestTimeout,
      })
    }
    if (!this.warmupBlueprintId) return
    const nextBlueprint = effective.blueprints.get(this.warmupBlueprintId)
    if (!nextBlueprint) return
    const max = this.config.openSandboxReadyReserve ?? effective.openSandboxWarmPoolMax
    if (!this.blueprint && !max) return
    this.blueprint = nextBlueprint
    if (!this.timer && max) {
      this.timer = setInterval(() => this.refill(), 1000)
      this.timer.unref()
    }
    this.requestRefill()
  }

  warmup(blueprint: Blueprint): void {
    if (this.closed || this.blueprint) return
    this.warmupBlueprintId = blueprint.id
    if (!(this.config.openSandboxReadyReserve ?? this.runtime().openSandboxWarmPoolMax)) return
    this.blueprint = blueprint
    this.timer = setInterval(() => this.refill(), 1000)
    this.timer.unref()
    this.refill()
  }

  async controllerReady(): Promise<boolean> {
    return !this.config.openSandboxReadyReserve || (!this.closed && this.controllerReconciled)
  }

  private refill(): void {
    const blueprint = this.blueprint
    if (!blueprint || this.closed || this.refillTask || Date.now() < this.retryAt) return
    this.refillRequested = false
    this.refillTask = this.fill(blueprint).then(() => {
      this.controllerReconciled = true
    }, error => this.backoffRefill(error)).finally(() => {
      this.refillTask = undefined
      if (this.refillRequested) this.refill()
    })
  }

  private backoffRefill(error: unknown) {
    this.lastRefillError = refillError(error)
    this.failureGeneration++
    if (this.closed || Date.now() < this.retryAt) return
    this.retryAt = Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(6, this.failures++))
    console.warn(`OpenSandbox warm pool refill failed (${this.lastRefillError}); retrying with backoff.`)
  }

  private async fill(blueprint: Blueprint) {
    const fillGeneration = this.failureGeneration
    const runtime = (await this.runtimeSettings?.current().catch(() => this.runtime())) ?? this.runtime()
    blueprint = this.blueprint ?? blueprint
    const spec = await this.creationSpec(blueprint)
    const compatibility = warmCompatibility(spec)
    const previous = this.warmGeneration
    if (previous?.compatibility !== compatibility) {
      this.warmGeneration = { compatibility, slots: this.slots.forGeneration?.(compatibility) ?? this.slots }
      if (previous) {
        const stale = await previous.slots.retire(true, undefined, [...this.preparing.keys()])
        await Promise.allSettled(stale.map(entry => this.retire(entry, previous.slots)))
      }
    }
    const generation = this.warmGeneration!
    const { slots } = generation
    const reserve = this.config.openSandboxReadyReserve
    const bounds = { min: reserve ?? runtime.openSandboxWarmPoolMin, max: reserve ?? runtime.openSandboxWarmPoolMax }
    const expired = await slots.retire(false, undefined, [...this.preparing.keys()])
    const surplus = await slots.trim(bounds, compatibility)
    const cleanup = new Map([...expired, ...surplus].map(entry => [entry.owner, entry]))
    const retired = await Promise.allSettled([...cleanup.values()].map(entry => this.retire(entry, slots)))
    if (retired.some(result => result.status === "rejected")) {
      console.warn("OpenSandbox idle cleanup failed; retrying on the next refill.")
    }
    const warmLifetime = this.warmLifetimeSeconds(blueprint, runtime)
    // Keep an ambiguous create reserved until its server-side TTL has elapsed.
    const holdSeconds = warmLifetime + Math.max(90, runtime.openSandboxReadyTimeoutSeconds) + 30
    const limit = runtime.openSandboxWarmPoolMaxConcurrentCreates
    if (this.closed || Date.now() < this.retryAt || this.preparing.size >= limit) return
    const target = await slots.target(bounds)
    let launched = 0
    while (!this.closed && Date.now() >= this.retryAt && this.preparing.size < limit && launched < limit) {
      const reserved = await slots.reserve(target, holdSeconds * 1000, compatibility)
      if (!reserved) break
      if (this.closed || Date.now() < this.retryAt) {
        await slots.free(reserved)
        break
      }
      launched++
      const failureGeneration = this.failureGeneration
      const preparation = this.prepareIdle(blueprint, spec, warmLifetime, generation, reserved).then(() => {
        if (failureGeneration === this.failureGeneration) {
          this.failures = 0
          this.lastRefillError = undefined
        }
      }, error => this.backoffRefill(error)).finally(() => {
        this.preparing.delete(reserved.owner)
        this.requestRefill()
      })
      this.preparing.set(reserved.owner, preparation)
    }
    if (this.lastRefillError && !this.preparing.size && await slots.count(target, compatibility) >= target &&
      fillGeneration === this.failureGeneration) {
      this.failures = 0
      this.lastRefillError = undefined
    }
  }

  private requestRefill() {
    this.refillRequested = true
    this.refill()
  }

  private async prepareIdle(blueprint: Blueprint, spec: CreationSpec, warmLifetimeSeconds: number, generation: WarmGeneration, reserved: Omit<WarmSlot, "sandboxId">) {
    const started = performance.now()
    const { slots } = generation
    const attempt: WarmCreateAttempt = { id: randomUUID() }
    const sandbox = await this.adapterFactory.warmCreate.run(attempt,
      () => this.create(spec, warmLifetimeSeconds, this.shutdown.signal)).catch(async error => {
      if (this.adapterFactory.rejectedCreates.has(error)) await slots.free(reserved)
      else await this.reconcileWarmCreate(attempt, reserved, slots).catch(() => {})
      throw error
    })
    const entry = { ...reserved, sandboxId: sandbox.id }
    let publishing = false
    try {
      if (!(await slots.record(entry))) throw new Error("Warm sandbox reservation expired")
      const runner = await this.readyRunner(sandbox, this.shutdown.signal)
      if (this.prewarmsAcp) await this.prewarmRunner(runner)
      // Do not hand out an idle sandbox about to reach its initial lease expiry.
      const availableMs = (warmLifetimeSeconds - 60) * 1000 - (performance.now() - started)
      if (generation !== this.warmGeneration) {
        await this.retire(entry, slots)
        return
      }
      if (this.closed || availableMs <= 0) throw new Error("Warm sandbox is no longer eligible")
      publishing = true
      if (!(await slots.publish(entry, availableMs))) throw new Error("Warm sandbox reservation expired")
    } catch (error) {
      const cleanup = async () => {
        if (!publishing || (await slots.retire(true, entry)).length) await this.retire(entry, slots)
      }
      await cleanup().catch(() => {})
      throw error
    } finally {
      await sandbox.close()
    }
  }

  private async reconcileWarmCreate(attempt: WarmCreateAttempt, reserved: Omit<WarmSlot, "sandboxId">, slots: WarmSlots) {
    let sandboxId = attempt.sandboxId
    if (!sandboxId) {
      const signal = AbortSignal.timeout(5000)
      const metadata = { [CREATE_ID_LABEL]: attempt.id }
      const { items } = await abortable(this.adapterFactory.budget.run(signal, () => this.manager.listSandboxInfos({ metadata })), signal)
      sandboxId = items.find(item => item.metadata?.[CREATE_ID_LABEL] === attempt.id)?.id
      // An unacknowledged POST can still commit after an empty lookup.
      if (!sandboxId) return
    }
    await this.retire({ ...reserved, sandboxId }, slots)
  }

  private async retire(entry: WarmSlot, slots: WarmSlots) {
    try {
      await this.manager.killSandbox(entry.sandboxId, AbortSignal.timeout(5000))
    } catch (error) {
      if (!(error instanceof SandboxApiException && error.statusCode === 404)) throw error
    }
    await slots.free(entry)
  }

  private async creationSpec(blueprint: Blueprint) {
    const { imageRef, placement } = resolveSandboxBlueprint(this.config, blueprint, await this.readSandboxPools())
    const origins = await (this.checkpointOrigins ??= allowedCheckpointOrigins(this.config))
    const networkPolicy = buildPluginNetworkPolicy(blueprint, this.config, origins)
    const extensions = buildPluginExtensions({ ...blueprint, placement })
    // Without a request the scheduler reserves no node disk for the sandbox.
    const storageRequest = blueprint.ephemeralStorageRequest ?? blueprint.ephemeralStorageLimit
    return {
      image: imageRef,
      entrypoint: blueprint.entrypoint ?? ["node", "/app/packages/runner/dist/index.js"],
      resource: {
        cpu: blueprint.cpuLimit,
        memory: blueprint.memoryLimit,
        ...(blueprint.ephemeralStorageLimit !== undefined ? { [ephemeralStorageResource]: blueprint.ephemeralStorageLimit } : {}),
      },
      // The server uses explicit requests as the entire map.
      ...(blueprint.cpuRequest !== undefined || blueprint.memoryRequest !== undefined
        || blueprint.ephemeralStorageRequest !== undefined ? {
        resourceRequests: {
          cpu: blueprint.cpuRequest ?? blueprint.cpuLimit,
          memory: blueprint.memoryRequest ?? blueprint.memoryLimit,
          ...(storageRequest !== undefined ? { [ephemeralStorageResource]: storageRequest } : {}),
        },
      } : {}),
      ...(networkPolicy ? { networkPolicy } : {}),
      ...(extensions ? { extensions } : {}),
      metadata: {
        "moyai.blueprint": blueprint.id,
        "moyai.profile": blueprint.runtimeProfile,
        [memoryLimitMetadata]: blueprint.memoryLimit,
        ...(blueprint.pluginSource
          ? { "moyai.sandbox-plugin": blueprint.id, "moyai.sandbox-source": blueprint.pluginSource }
          : {}),
        ...(placement?.nodePool ? { "moyai.node-pool": placement.nodePool } : {}),
        ...(blueprint.security ? { "moyai.run-as-root": String(blueprint.security.runAsRoot) } : {}),
      },
      env: {
        PORT: String(this.config.sandboxRunnerPort),
        HOME: "/workspace",
        ...(this.config.otelEndpoint
          ? {
              OTEL_EXPORTER_OTLP_ENDPOINT: this.config.otelEndpoint,
              OTEL_METRICS_EXPORTER: "none",
              OTEL_SERVICE_NAME: "moyai-runner",
            }
          : {}),
        ...this.config.voiceEnv,
        ...blueprint.env,
        ...(blueprint.computerUseEnabled !== undefined
          ? { MOYAI_COMPUTER_ENABLED: String(blueprint.computerUseEnabled) }
          : {}),
        ...(blueprint.security !== undefined
          ? { MOYAI_ALLOW_SUDO: String(blueprint.security.allowSudo) }
          : {}),
        MOYAI_PUBLIC_URL: this.config.publicUrl,
        MOYAI_INTERNAL_URL: this.config.internalUrl || this.config.publicUrl,
        MOYAI_ALLOWED_CHECKPOINT_ORIGINS: origins.join(","),
        MOYAI_RUNNER_BIND_PUBLIC_KEY: this.bindPublicKey ?? "",
        MOYAI_RUNNER_REQUIRE_SANDBOX_ID: String(this.config.openSandboxRequireRunnerSandboxId),
        ...(this.prewarmsAcp ? { MOYAI_ACP_PREWARM: "true" } : {}),
      },
    }
  }

  private sandboxBudget(signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(this.readyTimeoutSeconds() * 1000)
    return signal ? AbortSignal.any([signal, timeout]) : timeout
  }

  private create(spec: CreationSpec, seconds: number, signal?: AbortSignal) {
    const budget = this.sandboxBudget(signal)
    return withSpan("moyai.sandbox.create", {}, async () => {
      return this.adapterFactory.budget.run(budget, () => Sandbox.create({
        ...spec,
        adapterFactory: this.adapterFactory,
        connectionConfig: this.connectionConfig,
        timeoutSeconds: seconds,
        readyTimeoutSeconds: this.readyTimeoutSeconds(),
        skipHealthCheck: true,
        signal: budget,
      }))
    }, { recordSandboxTransportError: true })
  }

  private async readyRunner(sandbox: Sandbox, signal?: AbortSignal) {
    const budget = this.sandboxBudget(signal)
    const runner = await withSpan("moyai.sandbox.runner_endpoint", {},
      () => this.adapterFactory.budget.run(budget, () => this.resolveRunner(sandbox)),
      { recordSandboxTransportError: true })
    await withSpan("moyai.sandbox.runner_ready", {}, () => this.waitForRunnerReady(runner, budget),
      { recordSandboxTransportError: true })
    return runner
  }

  private async createReady(spec: CreationSpec, seconds: number) {
    const budget = this.sandboxBudget()
    const initialSeconds = Math.max(seconds, this.readyTimeoutSeconds() + leaseMarginSeconds)
    const sandbox = await this.create(spec, initialSeconds, budget)
    const runner = await this.readyRunner(sandbox, budget).catch(async error => {
      await this.manager.killSandbox(sandbox.id, AbortSignal.timeout(5000)).catch(() => {})
      await sandbox.close()
      throw error
    })
    if (initialSeconds > seconds) {
      await this.renew(sandbox.id, seconds, AbortSignal.timeout(5000)).catch(() => {
        console.warn(`Could not shorten the startup lease for sandbox ${sandbox.id}.`)
      })
    }
    return { sandbox, runner }
  }

  private async probeRunner({ endpoint, headers }: RunnerEndpoint, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(2000)
    let res: Response
    try {
      res = await fetch(`${endpoint}/health`, {
        headers: injectTraceHeaders(headers), redirect: "error",
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      })
      clearSandboxTransportError()
      await res.body?.cancel()
    } catch (error) {
      recordSandboxTransportError(error)
      signal?.throwIfAborted()
      return false
    }
    if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
      throw new Error(`Sandbox runner health check rejected: HTTP ${res.status}`)
    }
    return res.ok
  }

  private get prewarmsAcp(): boolean {
    return this.config.authMode === "litellm" || this.config.authMode === "accounts"
  }

  private async prewarmRunner({ endpoint, headers }: RunnerEndpoint): Promise<void> {
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(20_000)])
    await withSpan("moyai.sandbox.acp_prewarm", {}, async span => {
      try {
        const response = await fetch(`${endpoint}/acp/prewarm`, {
          method: "POST", headers: injectTraceHeaders(headers), signal, redirect: "error",
        })
        if (!response.ok) {
          await response.body?.cancel()
          throw new Error(`Sandbox ACP prewarm failed: HTTP ${response.status}`)
        }
        const result = await response.json() as { prewarmed?: boolean } | null
        if (result?.prewarmed !== true) throw new Error("Sandbox ACP prewarm did not prepare a session")
        span.setAttribute("moyai.acp.prewarmed", true)
      } catch (error) {
        span.setAttribute("moyai.acp.prewarmed", false)
        throw error
      }
    })
  }

  private async waitForRunnerReady(runner: RunnerEndpoint, signal?: AbortSignal) {
    const seconds = this.readyTimeoutSeconds()
    const timeout = AbortSignal.timeout(seconds * 1000)
    const budget = signal ? AbortSignal.any([timeout, signal]) : timeout
    try {
      for (let attempt = 0; !(await this.probeRunner(runner, budget)); attempt++) await backoff(attempt, budget)
    } catch (error) {
      if (!budget.aborted || budget.reason?.name !== "TimeoutError") throw error
      throw new DOMException(`Sandbox runner did not become healthy within ${seconds}s`, "TimeoutError")
    }
  }

  async allocate(sessionId: string, blueprint: Blueprint, signal?: AbortSignal, options?: AllocateOptions): Promise<AllocatedSandbox> {
    return withSpan(
      "moyai.sandbox.allocate",
      {
        "moyai.session_id": sessionId,
        "moyai.blueprint_id": blueprint.id,
        "moyai.runtime_profile": blueprint.runtimeProfile,
        "moyai.sandbox.provider": "opensandbox",
      },
      async (span) => {
        if (this.closed) throw new Error("Sandbox provider is closed")
        const runtime = (await this.runtimeSettings?.current().catch(() => this.runtime())) ?? this.runtime()
        const metric = { blueprint: blueprint.id, profile: blueprint.runtimeProfile }
        const reserve = this.config.openSandboxReadyReserve
        const max = reserve ?? runtime.openSandboxWarmPoolMax
        let spec = await this.creationSpec(blueprint)
        // A durable caller parks the turn as queued and retries through its
        // own machinery, so it takes one pass at the pool instead of holding
        // an in-process wait, and overflow throws instead of creating.
        const queueOverflow = Boolean(options?.queueOnOverflow) && runtime.openSandboxWarmPoolOverflow === "queue"
        const waitForWarm = Boolean(reserve && this.blueprint?.id === blueprint.id) && !queueOverflow
        const waitSignal = AbortSignal.any([
          this.shutdown.signal,
          ...(signal ? [signal] : []),
          ...(waitForWarm ? [AbortSignal.timeout(runtime.openSandboxReadyTimeoutSeconds * 1000)] : []),
        ])
        if (!this.warmGeneration && max && this.blueprint?.id === blueprint.id && !queueOverflow && !waitForWarm) {
          await this.refillTask
        }
        let reason = !max ? "disabled" : !this.blueprint ? "not_started"
          : this.blueprint.id !== blueprint.id ? "blueprint_mismatch"
          : "empty"
        const waitForRefill = () => {
          span.setAttribute("moyai.sandbox.warm_pool_waiting", true)
          return delay(200, undefined, { signal: waitSignal })
        }
        if (reason === "empty") {
          warm: do {
            const generation = this.warmGeneration
            const compatibility = warmCompatibility(spec)
            if (!generation || generation.compatibility !== compatibility) {
              reason = "configuration_changed"
              this.requestRefill()
              if (!waitForWarm) break
              await waitForRefill()
              spec = await this.creationSpec(blueprint)
              continue
            }
            reason = "empty"
            const { slots } = generation
            if (!waitForWarm) {
              void slots.recordAllocation(max - runtime.openSandboxWarmPoolMin)
                .catch(() => {}).finally(() => this.requestRefill())
            }
            const deadline = AbortSignal.any([waitSignal, AbortSignal.timeout(
              Math.min(WARM_ATTACH_TIMEOUT_MS, runtime.openSandboxReadyTimeoutSeconds * 1000),
            )])
            for (let attempt = 0; attempt < Math.min(max, MAX_WARM_ATTACH_ATTEMPTS) && !deadline.aborted; attempt++) {
              let entry: WarmSlot | undefined
              try {
                entry = await withSpan("moyai.sandbox.take_warm_slot", {},
                  () => slots.take(max, compatibility))
              } catch {
                reason = "pool_unavailable"
              }
              if (attempt === 0 || entry) this.requestRefill()
              if (!entry) break
              let runner: RunnerEndpoint
              try {
                runner = await withSpan("moyai.sandbox.attach_warm", {}, async () => {
                  const runner = await this.connect(entry.sandboxId, deadline)
                  if (!(await this.probeRunner(runner, deadline))) throw new Error("Warm sandbox runner is no longer healthy")
                  const activity = await this.checkActivity(runner.endpoint, runner.headers, deadline)
                  if (!(activity.canStartTurn ?? activity.canRelease)) {
                    throw new Error(`Warm sandbox is not admission-ready: ${activity.reason ?? "active work detected"}`)
                  }
                  await this.renew(entry.sandboxId, leaseSeconds(blueprint, runtime), deadline)
                  deadline.throwIfAborted()
                  return runner
                }, { recordSandboxTransportError: true })
              } catch (error) {
                reason = "unhealthy_idle"
                if (!(error instanceof StaleRunnerIdentity)) {
                  void this.manager.killSandbox(entry.sandboxId, AbortSignal.timeout(5000)).catch(() => {})
                }
                continue
              }
              spec = await this.creationSpec(blueprint).catch(error => {
                void this.manager.killSandbox(entry.sandboxId, AbortSignal.timeout(5000)).catch(() => {})
                throw error
              })
              if (warmCompatibility(spec) !== compatibility) {
                reason = "configuration_changed"
                void this.manager.killSandbox(entry.sandboxId, AbortSignal.timeout(5000)).catch(() => {})
                this.requestRefill()
                if (waitForWarm) {
                  await waitForRefill()
                  spec = await this.creationSpec(blueprint)
                  continue warm
                }
                break warm
              }
              getMoyaiMetrics().warmPoolHits.add(1, metric)
              span.setAttribute("moyai.sandbox.id", entry.sandboxId)
              span.setAttribute("moyai.sandbox.from_warm_pool", true)
              return {
                ...runner, sandboxId: entry.sandboxId, fromWarmPool: true, profile: blueprint.runtimeProfile, leaseRenewed: true,
              }
            }
            if (waitForWarm) {
              await waitForRefill()
              spec = await this.creationSpec(blueprint)
            }
          } while (waitForWarm)
        }
        waitSignal.throwIfAborted()
        span.setAttribute("moyai.sandbox.from_warm_pool", false)
        span.setAttribute("moyai.sandbox.warm_pool_miss_reason", reason)
        getMoyaiMetrics().warmPoolMisses.add(1, metric)
        // An enabled, started pool that warms this blueprint keeps overflow off
        // the cold-create path when the caller can queue the turn durably. A
        // ready reserve never creates per turn, so there every miss parks; a
        // legacy pool also parks while a new generation starts, but keeps its
        // fresh-sandbox fallback when an idle runner is rejected at attach time.
        const queueReasons = reserve
          ? ["empty", "configuration_changed", "unhealthy_idle", "pool_unavailable"]
          : ["empty", "configuration_changed"]
        if (queueOverflow && queueReasons.includes(reason)) {
          span.setAttribute("moyai.sandbox.overflow_queued", true)
          throw new WarmPoolExhausted(reason)
        }
        const { sandbox, runner } = await this.createReady(spec, leaseSeconds(blueprint, runtime))
        await sandbox.close()
        span.setAttribute("moyai.sandbox.id", sandbox.id)
        return { ...runner, sandboxId: sandbox.id, fromWarmPool: false, profile: blueprint.runtimeProfile }
      },
      { recordSandboxTransportError: true },
    )
  }

  private async resolveRunner(sandbox: Sandbox): Promise<RunnerEndpoint> {
    const ep = await sandbox.getEndpoint(this.config.sandboxRunnerPort)
    const endpoint = ep.endpoint.startsWith("http") ? ep.endpoint : `${this.config.openSandboxProtocol}://${ep.endpoint}`
    return { endpoint, headers: { ...ep.headers, [RUNNER_SANDBOX_ID_HEADER]: sandbox.id } }
  }

  async connect(sandboxId: string, signal?: AbortSignal): Promise<RunnerEndpoint> {
    const budget = this.sandboxBudget(signal)
    return this.adapterFactory.budget.run(budget, async () => {
      let state: string | undefined
      try {
        for (let attempt = 0; ; attempt++) {
          const info = await retryTransient(() => this.manager.getSandboxInfo(sandboxId), budget)
          state = info.status?.state ?? "unknown"
          if (info.id !== sandboxId || UNUSABLE_SANDBOX_STATES.has(state)) {
            throw new StaleSandboxError(sandboxId, info.id !== sandboxId
              ? `the control plane resolved sandbox ${info.id}`
              : `the control plane reports state ${state}`)
          }
          if (state === "Running") break
          if (!TRANSITIONAL_SANDBOX_STATES.has(state)) throw new SandboxNotReady(`Sandbox is not ready (state: ${state})`)
          await backoff(attempt, budget)
        }
      } catch (error) {
        if (budget.aborted && state && TRANSITIONAL_SANDBOX_STATES.has(state) && !(error instanceof StaleSandboxError)) {
          throw new SandboxNotReady(`Sandbox is not ready (state: ${state})`, { cause: error })
        }
        throw error
      }
      const sandbox = await Sandbox.connect({
        sandboxId, connectionConfig: this.connectionConfig, adapterFactory: this.adapterFactory,
        skipHealthCheck: true, signal: budget,
      })
      try {
        return await this.resolveRunner(sandbox)
      } finally {
        await sandbox.close()
      }
    })
  }

  async renew(sandboxId: string, seconds: number, signal?: AbortSignal) {
    if (signal) {
      signal.throwIfAborted()
      await abortable(this.adapterFactory.budget.run(signal, () => this.manager.renewSandbox(sandboxId, seconds)), signal)
      return
    }
    await this.manager.renewSandbox(sandboxId, seconds)
  }

  async diagnoseFailure(sandboxId: string, signal?: AbortSignal): Promise<SandboxFailureDiagnosis | undefined> {
    const deadline = AbortSignal.timeout(5_000)
    const budget = signal ? AbortSignal.any([signal, deadline]) : deadline
    if (budget.aborted) return undefined
    let info: SandboxInfo
    try {
      info = await abortable(this.adapterFactory.budget.run(budget, () => this.manager.getSandboxInfo(sandboxId)), budget)
    } catch {
      return undefined
    }
    const status = info?.status
    if (!status || !["Failed", "Terminated", "Error"].includes(status.state)
        || !(oomStatus.test(status.reason ?? "") || oomStatus.test(status.message ?? ""))) return undefined
    const memoryLimit = info.metadata?.[memoryLimitMetadata]
    return { kind: "oom", ...(memoryLimit && { memoryLimit }) }
  }

  async release(sandboxId: string) {
    await withSpan(
      "moyai.sandbox.release",
      { "moyai.sandbox.id": sandboxId, "moyai.sandbox.provider": "opensandbox" },
      async () => {
        await this.manager.killSandbox(sandboxId)
      },
    )
  }

  async checkActivity(endpoint: string, headers?: Record<string, string>, signal?: AbortSignal): Promise<RunnerActivity> {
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

  async status(): Promise<PoolStatus> {
    const generation = this.warmGeneration
    const warmAvailable = generation ? await generation.slots.count(
      this.config.openSandboxReadyReserve ?? this.runtime().openSandboxWarmPoolMax, generation.compatibility) : 0
    const boundActive = await this.countBound()
    return { provider: "opensandbox", profile: this.config.runtimeProfile, warmAvailable,
      boundActive, totalCapacity: warmAvailable + boundActive,
      ...(this.lastRefillError && { warmRefillError: this.lastRefillError }) }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.unsubscribeRuntime?.()
    clearInterval(this.timer)
    this.shutdown.abort()
    await this.refillTask
    await Promise.all(this.preparing.values())
    try {
      const slots = this.warmGeneration?.slots ?? this.slots
      const results = await Promise.allSettled((await slots.retire(true)).map(entry => this.retire(entry, slots)))
      if (results.some(result => result.status === "rejected")) console.warn("OpenSandbox idle shutdown cleanup failed; leases will expire.")
    } catch {
      console.warn("OpenSandbox idle shutdown cleanup failed; leases will expire.")
    } finally {
      await this.manager.close()
    }
  }
}

/**
 * Warm-endpoint pool provider for Kubernetes namespaces without OpenSandbox CRDs
 * (e.g. dev/sandbox namespaces with a StatefulSet of prewarmed @moyai/runner Pods)
 * and local development/tests.
 */
export class WarmEndpointPoolProvider implements SandboxProvider {
  private readonly allEndpoints: string[]
  private readonly bound = new Map<string, string>() // sandboxId -> endpoint
  private readonly bindKey?: KeyObject
  private checkpointOrigins?: Promise<string[]>

  constructor(
    endpoints: string[],
    private readonly profile: RuntimeProfile = "portable",
    private readonly countBound?: () => Promise<number>,
    private readonly config?: AppConfig,
  ) {
    this.bindKey = bindSigningKey(config?.runnerBindPrivateKey)
    this.allEndpoints = endpoints
      .map((e) => {
        let s = e.trim()
        while (s.endsWith("/")) s = s.slice(0, -1)
        return s
      })
      .filter(Boolean)
  }

  private async reset(endpoint: string, action: RunnerReset["action"], sessionId?: string) {
    const signal = AbortSignal.timeout(5000)
    const options = { signal, redirect: "error" as const }
    let body: object = { [action]: sessionId }
    if (this.bindKey && this.config) {
      const origins = action === "bind" ? await (this.checkpointOrigins ??= allowedCheckpointOrigins(this.config)) : []
      const challengeResponse = await fetch(`${endpoint}/reset/challenge`, {
        ...options, headers: injectTraceHeaders(),
      })
      if (!challengeResponse.ok) {
        await challengeResponse.body?.cancel()
        throw new Error("Runner reset challenge unavailable")
      }
      const { challenge } = await challengeResponse.json() as { challenge: unknown }
      const payload = JSON.stringify(RunnerResetSchema.parse({
        challenge, nonce: randomUUID(), expiresAt: Date.now() + RUNNER_RESET_TTL_MS - 5_000, action, sessionId, origins,
      }))
      body = { payload, signature: sign(null, Buffer.from(payload), this.bindKey).toString("base64url") }
    }
    const response = await fetch(`${endpoint}/reset`, {
      ...options, method: "POST", headers: injectTraceHeaders({ "content-type": "application/json" }),
      body: JSON.stringify(body),
    })
    await response.body?.cancel()
    return response
  }

  async allocate(sessionId: string, blueprint: Blueprint): Promise<AllocatedSandbox> {
    return withSpan(
      "moyai.sandbox.allocate",
      {
        "moyai.session_id": sessionId,
        "moyai.blueprint_id": blueprint.id,
        "moyai.runtime_profile": this.profile,
        "moyai.sandbox.provider": "warm-endpoints",
      },
      async (span) => {
        for (const endpoint of this.allEndpoints) {
          const response = await this.reset(endpoint, "bind", sessionId).catch(() => null)
          if (!response?.ok) continue
          const sandboxId = `sbx-${sessionId}-${Date.now().toString(36)}`
          if (!this.countBound) this.bound.set(sandboxId, endpoint)
          getMoyaiMetrics().warmPoolHits.add(1, { blueprint: blueprint.id, profile: this.profile })
          span.setAttribute("moyai.sandbox.id", sandboxId)
          span.setAttribute("moyai.sandbox.from_warm_pool", true)
          return { sandboxId, endpoint, fromWarmPool: true, profile: this.profile }
        }
        getMoyaiMetrics().warmPoolMisses.add(1, { blueprint: blueprint.id, profile: this.profile })
        throw new Error("No free warm sandbox endpoints. Set OPENSANDBOX_DOMAIN or MOYAI_SANDBOX_ENDPOINTS.")
      },
    )
  }

  async release(sandboxId: string, endpoint = this.bound.get(sandboxId), sessionId?: string): Promise<void> {
    if (!endpoint) return
    await withSpan(
      "moyai.sandbox.release",
      { "moyai.sandbox.id": sandboxId, "moyai.sandbox.provider": "warm-endpoints" },
      async () => {
        const response = await this.reset(endpoint, "release", sessionId)
        if (!response.ok) throw new Error(`Runner reset failed (${response.status})`)
        this.bound.delete(sandboxId)
      },
    )
  }

  async checkActivity(endpoint: string): Promise<RunnerActivity> {
    const res = await fetch(`${endpoint}/activity`, {
      headers: injectTraceHeaders(),
      signal: AbortSignal.timeout(3000),
    })
    if (!res.ok) throw new Error(`Activity probe failed (${res.status})`)
    return (await res.json()) as RunnerActivity
  }

  async status(): Promise<PoolStatus> {
    const boundActive = this.countBound ? await this.countBound() : this.bound.size
    return {
      provider: "warm-endpoints",
      profile: this.profile,
      warmAvailable: Math.max(0, this.allEndpoints.length - boundActive),
      boundActive,
      totalCapacity: this.allEndpoints.length,
    }
  }

  async close(): Promise<void> {
    this.bound.clear()
  }
}

export function createSandboxProvider(
  config: AppConfig,
  countBound?: () => Promise<number>,
  slots?: WarmSlots,
  runtimeSettings?: RuntimeSettings,
  readSandboxPools?: ReadSandboxPoolsConfig,
): SandboxProvider {
  if (config.openSandboxDomain) {
    return new OpenSandboxProvider(config, countBound, slots, runtimeSettings, readSandboxPools)
  }
  const endpoints = (config.sandboxEndpoints ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  return new WarmEndpointPoolProvider(endpoints, config.runtimeProfile, countBound, config)
}
