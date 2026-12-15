import {
  AcquirePolicy,
  ConnectionConfig,
  InMemoryPoolStateStore,
  Sandbox,
  SandboxPool,
} from "@alibaba-group/opensandbox"
import { SpanKind } from "@opentelemetry/api"
import type { Blueprint, RunnerActivity, RuntimeProfile } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { injectTraceHeaders, moyaiMetrics, withSpan } from "../telemetry.js"

export interface AllocatedSandbox {
  sandboxId: string
  endpoint: string
  fromWarmPool: boolean
  profile: RuntimeProfile
}

export interface PoolStatus {
  provider: "opensandbox" | "warm-endpoints"
  profile: RuntimeProfile
  warmAvailable: number
  boundActive: number
  totalCapacity: number
}

export interface SandboxProvider {
  allocate(sessionId: string, blueprint: Blueprint): Promise<AllocatedSandbox>
  release(sandboxId: string): Promise<void>
  checkActivity(endpoint: string): Promise<RunnerActivity>
  status(): PoolStatus
  close(): Promise<void>
}

/**
 * Production OpenSandbox provider using the official @alibaba-group/opensandbox SDK.
 * Supports Portable Kubernetes warm Pod pools (default) and Fast Sandbox Firecracker pools.
 */
export class OpenSandboxProvider implements SandboxProvider {
  private readonly connectionConfig: ConnectionConfig
  private readonly pools = new Map<string, SandboxPool>()
  private readonly activeSandboxes = new Map<string, Sandbox>()

  constructor(private readonly config: AppConfig) {
    this.connectionConfig = new ConnectionConfig({
      domain: config.openSandboxDomain,
      apiKey: config.openSandboxApiKey,
      protocol: config.openSandboxProtocol,
      requestTimeoutSeconds: 90,
    })
  }

  private async waitForRunnerReady(endpoint: string, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(2000) })
        if (res.ok) return
      } catch {
        // runner still booting behind execd
      }
      await new Promise((r) => setTimeout(r, 400))
    }
    throw new Error(`Sandbox runner at ${endpoint} did not become healthy within ${timeoutMs}ms`)
  }

  private async getOrStartPool(blueprint: Blueprint): Promise<SandboxPool> {
    const existing = this.pools.get(blueprint.id)
    if (existing) return existing

    const maxIdle = Math.max(1, Math.min(blueprint.warmPoolMax, 2))
    const pool = SandboxPool.create({
      poolName: `moyai-${blueprint.id}`,
      ownerId: `moyai-server-${process.pid}`,
      maxIdle,
      warmupConcurrency: Math.min(Math.max(1, blueprint.warmPoolMin), maxIdle),
      idleTimeoutSeconds: blueprint.idleTimeoutSeconds,
      stateStore: new InMemoryPoolStateStore(),
      connectionConfig: this.connectionConfig,
      creationSpec: {
        image: this.config.sandboxImage || blueprint.imageRef,
        entrypoint: ["node", "/app/packages/runner/dist/index.js"],
        resource: { cpu: blueprint.cpuLimit, memory: blueprint.memoryLimit },
        metadata: {
          "moyai.blueprint": blueprint.id,
          "moyai.profile": blueprint.runtimeProfile,
        },
        env: {
          PORT: String(this.config.sandboxRunnerPort),
          ...(this.config.otelEndpoint
            ? {
                OTEL_EXPORTER_OTLP_ENDPOINT: this.config.otelEndpoint,
                OTEL_SERVICE_NAME: "moyai-runner",
              }
            : {}),
          ...blueprint.env,
        },
      },
    })
    await pool.start()
    this.pools.set(blueprint.id, pool)
    return pool
  }

  async allocate(sessionId: string, blueprint: Blueprint): Promise<AllocatedSandbox> {
    return withSpan(
      "moyai.sandbox.allocate",
      {
        "moyai.session_id": sessionId,
        "moyai.blueprint_id": blueprint.id,
        "moyai.runtime_profile": blueprint.runtimeProfile,
        "moyai.sandbox.provider": "opensandbox",
      },
      async (span) => {
        const pool = await this.getOrStartPool(blueprint)
        const sandbox = await pool.acquire({
          sandboxTimeoutSeconds: blueprint.idleTimeoutSeconds,
          policy: AcquirePolicy.RETRY_NEXT_IDLE_THEN_CREATE,
        })
        this.activeSandboxes.set(sandbox.id, sandbox)

        const ep = await sandbox.getEndpoint(this.config.sandboxRunnerPort)
        const endpoint = ep.endpoint.startsWith("http")
          ? ep.endpoint
          : `${this.config.openSandboxProtocol}://${ep.endpoint}`

        await this.waitForRunnerReady(endpoint)

        const fromWarmPool = true
        span.setAttribute("moyai.sandbox_id", sandbox.id)
        span.setAttribute("moyai.sandbox.from_warm_pool", fromWarmPool)
        moyaiMetrics.warmPoolHits.add(1, { blueprint: blueprint.id, profile: blueprint.runtimeProfile })

        return {
          sandboxId: sandbox.id,
          endpoint,
          fromWarmPool,
          profile: blueprint.runtimeProfile,
        }
      },
    )
  }

  async release(sandboxId: string): Promise<void> {
    return withSpan(
      "moyai.sandbox.release",
      { "moyai.sandbox_id": sandboxId, "moyai.sandbox.provider": "opensandbox" },
      async () => {
        const sandbox = this.activeSandboxes.get(sandboxId)
        if (!sandbox) return
        this.activeSandboxes.delete(sandboxId)
        try {
          await sandbox.kill()
          await sandbox.close()
        } catch {
          // best-effort teardown
        }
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

  status(): PoolStatus {
    return {
      provider: "opensandbox",
      profile: this.config.runtimeProfile,
      warmAvailable: this.pools.size,
      boundActive: this.activeSandboxes.size,
      totalCapacity: this.pools.size + this.activeSandboxes.size,
    }
  }

  async close(): Promise<void> {
    for (const pool of this.pools.values()) {
      await pool.shutdown(true).catch(() => {})
    }
    this.pools.clear()
    this.activeSandboxes.clear()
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
  private readonly endpointToSandbox = new Map<string, string>()

  constructor(
    endpoints: string[],
    private readonly profile: RuntimeProfile = "portable",
  ) {
    this.allEndpoints = endpoints
      .map((e) => {
        let s = e.trim()
        while (s.endsWith("/")) s = s.slice(0, -1)
        return s
      })
      .filter(Boolean)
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
        const free = this.allEndpoints.find((ep) => !this.endpointToSandbox.has(ep))
        const endpoint = free ?? this.allEndpoints[0]
        if (!endpoint) {
          moyaiMetrics.warmPoolMisses.add(1, { blueprint: blueprint.id, profile: this.profile })
          throw new Error(
            "No warm sandbox endpoints configured. Set OPENSANDBOX_DOMAIN or MOYAI_SANDBOX_ENDPOINTS.",
          )
        }
        // Ensure recycled or post-restart warm runner pods start unbound and clean
        if (free) {
          await withSpan(
            "moyai.sandbox.reset",
            { "moyai.session_id": sessionId },
            () =>
              fetch(`${endpoint}/reset`, {
                method: "POST",
                headers: injectTraceHeaders(),
                signal: AbortSignal.timeout(5000),
              }).catch(() => {}),
            { kind: SpanKind.CLIENT },
          )
        }
        const sandboxId = `sbx-${sessionId.slice(0, 8)}-${Date.now().toString(36)}`
        this.bound.set(sandboxId, endpoint)
        this.endpointToSandbox.set(endpoint, sandboxId)
        span.setAttribute("moyai.sandbox_id", sandboxId)
        span.setAttribute("moyai.sandbox.from_warm_pool", Boolean(free))
        moyaiMetrics.warmPoolHits.add(1, { blueprint: blueprint.id, profile: this.profile })
        return {
          sandboxId,
          endpoint,
          fromWarmPool: Boolean(free),
          profile: this.profile,
        }
      },
    )
  }

  async release(sandboxId: string): Promise<void> {
    return withSpan(
      "moyai.sandbox.release",
      { "moyai.sandbox_id": sandboxId, "moyai.sandbox.provider": "warm-endpoints" },
      async () => {
        const endpoint = this.bound.get(sandboxId)
        if (!endpoint) return
        await fetch(`${endpoint}/reset`, {
          method: "POST",
          headers: injectTraceHeaders(),
          signal: AbortSignal.timeout(5000),
        }).catch(() => {})
        this.bound.delete(sandboxId)
        if (this.endpointToSandbox.get(endpoint) === sandboxId) {
          this.endpointToSandbox.delete(endpoint)
        }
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

  status(): PoolStatus {
    const boundActive = this.bound.size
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
    this.endpointToSandbox.clear()
  }
}

export function createSandboxProvider(config: AppConfig): SandboxProvider {
  if (config.openSandboxDomain) {
    return new OpenSandboxProvider(config)
  }
  const endpoints = (config.sandboxEndpoints ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  return new WarmEndpointPoolProvider(endpoints, config.runtimeProfile)
}
