import {
  AcquirePolicy,
  ConnectionConfig,
  InMemoryPoolStateStore,
  Sandbox,
  SandboxPool,
  SandboxManager,
  PooledSandboxCreateReason,
} from "@alibaba-group/opensandbox"
import type { Blueprint, RunnerActivity, RuntimeProfile } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { injectTraceHeaders, moyaiMetrics, withSpan } from "../telemetry.js"

export interface RunnerEndpoint {
  endpoint: string
  headers?: Record<string, string>
}

// Leave time for the last renewal interval, idle reaping and checkpoint upload.
export function leaseSeconds(blueprint: Blueprint) {
  return blueprint.idleTimeoutSeconds + 180
}

export interface AllocatedSandbox extends RunnerEndpoint {
  sandboxId: string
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
  release(sandboxId: string, endpoint?: string, sessionId?: string): Promise<void>
  connect?(sandboxId: string): Promise<RunnerEndpoint>
  renew?(sandboxId: string, seconds: number): Promise<void>
  checkActivity(endpoint: string, headers?: Record<string, string>): Promise<RunnerActivity>
  status(): PoolStatus | Promise<PoolStatus>
  close(): Promise<void>
}

/**
 * Production OpenSandbox provider using the official @alibaba-group/opensandbox SDK.
 * Supports Portable Kubernetes warm Pod pools (default) and Fast Sandbox Firecracker pools.
 */
export class OpenSandboxProvider implements SandboxProvider {
  private readonly connectionConfig: ConnectionConfig
  private readonly pools = new Map<string, Promise<SandboxPool>>()
  private readonly manager: SandboxManager
  private readonly direct = new WeakSet<Sandbox>()

  constructor(private readonly config: AppConfig, private readonly countBound: () => Promise<number> = async () => 0) {
    this.connectionConfig = new ConnectionConfig({
      domain: config.openSandboxDomain,
      apiKey: config.openSandboxApiKey,
      protocol: config.openSandboxProtocol,
      requestTimeoutSeconds: Math.max(90, config.openSandboxReadyTimeoutSeconds),
    })
    this.manager = SandboxManager.create({ connectionConfig: this.connectionConfig })
  }

  private async waitForRunnerReady({ endpoint, headers }: RunnerEndpoint, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${endpoint}/health`, {
          headers: injectTraceHeaders(headers),
          redirect: "error",
          signal: AbortSignal.timeout(2000),
        })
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
      acquireReadyTimeoutSeconds: this.config.openSandboxReadyTimeoutSeconds,
      warmupReadyTimeoutSeconds: this.config.openSandboxReadyTimeoutSeconds,
      stateStore: new InMemoryPoolStateStore(),
      connectionConfig: this.connectionConfig,
      sandboxCreator: async ctx => {
        const sandbox = await Sandbox.create({
          ...ctx.creationSpec, connectionConfig: ctx.createConnectionConfig,
          timeoutSeconds: ctx.idleTimeoutSeconds, readyTimeoutSeconds: ctx.readyTimeoutSeconds,
          skipHealthCheck: ctx.skipHealthCheck, signal: ctx.signal,
        })
        if (ctx.reason === PooledSandboxCreateReason.DIRECT_CREATE) this.direct.add(sandbox)
        return sandbox
      },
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
          HOME: "/workspace",
          ...(this.config.otelEndpoint
            ? {
                OTEL_EXPORTER_OTLP_ENDPOINT: this.config.otelEndpoint,
                OTEL_SERVICE_NAME: "moyai-runner",
              }
            : {}),
          ...blueprint.env,
          MOYAI_PUBLIC_URL: this.config.publicUrl,
          MOYAI_INTERNAL_URL: this.config.internalUrl || this.config.publicUrl,
        },
      },
    })
    const ready = pool.start().then(() => pool)
    this.pools.set(blueprint.id, ready)
    try {
      return await ready
    } catch (error) {
      this.pools.delete(blueprint.id)
      throw error
    }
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
          sandboxTimeoutSeconds: leaseSeconds(blueprint),
          policy: AcquirePolicy.RETRY_NEXT_IDLE_THEN_CREATE,
        })
        try {
          const runner = await this.resolveRunner(sandbox)
          await this.waitForRunnerReady(runner)
          const fromWarmPool = !this.direct.has(sandbox)
          const counter = fromWarmPool ? moyaiMetrics.warmPoolHits : moyaiMetrics.warmPoolMisses
          counter.add(1, { blueprint: blueprint.id, profile: blueprint.runtimeProfile })
          span.setAttribute("moyai.sandbox.id", sandbox.id)
          span.setAttribute("moyai.sandbox.from_warm_pool", fromWarmPool)
          return { ...runner, sandboxId: sandbox.id, fromWarmPool, profile: blueprint.runtimeProfile }
        } catch (error) {
          await sandbox.kill().catch(() => {})
          throw error
        } finally {
          await sandbox.close()
        }
      },
    )
  }

  private async resolveRunner(sandbox: Sandbox): Promise<RunnerEndpoint> {
    const ep = await sandbox.getEndpoint(this.config.sandboxRunnerPort)
    const endpoint = ep.endpoint.startsWith("http") ? ep.endpoint : `${this.config.openSandboxProtocol}://${ep.endpoint}`
    return { endpoint, headers: ep.headers }
  }

  async connect(sandboxId: string): Promise<RunnerEndpoint> {
    const sandbox = await Sandbox.connect({ sandboxId, connectionConfig: this.connectionConfig, skipHealthCheck: true })
    try {
      return await this.resolveRunner(sandbox)
    } finally {
      await sandbox.close()
    }
  }

  async renew(sandboxId: string, seconds: number) {
    await this.manager.renewSandbox(sandboxId, seconds)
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

  async checkActivity(endpoint: string, headers?: Record<string, string>): Promise<RunnerActivity> {
    const res = await fetch(`${endpoint}/activity`, {
      headers: injectTraceHeaders(headers),
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    })
    if (!res.ok) throw new Error(`Activity probe failed (${res.status})`)
    return (await res.json()) as RunnerActivity
  }

  async status(): Promise<PoolStatus> {
    const snapshots = await Promise.all([...this.pools.values()].map(async pool => (await pool).snapshot()))
    const warmAvailable = snapshots.reduce((count, snapshot) => count + snapshot.idleCount, 0)
    const boundActive = await this.countBound()
    return { provider: "opensandbox", profile: this.config.runtimeProfile, warmAvailable,
      boundActive, totalCapacity: warmAvailable + boundActive }
  }

  async close(): Promise<void> {
    for (const pool of this.pools.values()) {
      await pool.then(p => p.shutdown(true)).catch(() => {})
    }
    this.pools.clear()
    await this.manager.close()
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

  constructor(
    endpoints: string[],
    private readonly profile: RuntimeProfile = "portable",
    private readonly countBound?: () => Promise<number>,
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
        for (const endpoint of this.allEndpoints) {
          const response = await fetch(`${endpoint}/reset`, {
            method: "POST",
            headers: injectTraceHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ bind: sessionId }),
            signal: AbortSignal.timeout(5000),
          }).catch(() => null)
          if (!response?.ok) continue
          const sandboxId = `sbx-${sessionId}-${Date.now().toString(36)}`
          if (!this.countBound) this.bound.set(sandboxId, endpoint)
          moyaiMetrics.warmPoolHits.add(1, { blueprint: blueprint.id, profile: this.profile })
          span.setAttribute("moyai.sandbox.id", sandboxId)
          span.setAttribute("moyai.sandbox.from_warm_pool", true)
          return { sandboxId, endpoint, fromWarmPool: true, profile: this.profile }
        }
        moyaiMetrics.warmPoolMisses.add(1, { blueprint: blueprint.id, profile: this.profile })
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
        const response = await fetch(`${endpoint}/reset`, {
          method: "POST",
          headers: injectTraceHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ release: sessionId }),
          signal: AbortSignal.timeout(5000),
        })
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

export function createSandboxProvider(config: AppConfig, countBound?: () => Promise<number>): SandboxProvider {
  if (config.openSandboxDomain) {
    return new OpenSandboxProvider(config, countBound)
  }
  const endpoints = (config.sandboxEndpoints ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  return new WarmEndpointPoolProvider(endpoints, config.runtimeProfile, countBound)
}
