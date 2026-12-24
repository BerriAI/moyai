import { createPublicKey, randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer, type Socket } from "node:net"
import { setTimeout as delay } from "node:timers/promises"
import { SandboxGroupClient, type SandboxesOperations, type Sandbox } from "@azure/containerapps-sandbox"
import { DefaultAzureCredential } from "@azure/identity"
import { RUNNER_SANDBOX_ID_HEADER, type Blueprint } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { withSpan } from "../telemetry.js"
import type { AllocatedSandbox, PoolStatus, SandboxProvider } from "./opensandbox.js"
import type { RuntimeSettings } from "./runtime-settings.js"
import { bindSigningKey, checkRunnerActivity, SandboxNotReady, StaleSandboxError } from "./sandbox-runner.js"
import { allowedCheckpointOrigins } from "./storage.js"

type AzureConfig = NonNullable<AppConfig["azureSandbox"]>
type Client = Pick<SandboxesOperations, "create" | "get" | "delete" | "startPortForward" | "list">

function azureClient(settings: AzureConfig) {
  // Never automatically replay a create if its response is lost.
  return new SandboxGroupClient(new DefaultAzureCredential(), settings.endpoint, settings.subscriptionId,
    settings.resourceGroup, settings.group, { retryOptions: { maxRetries: 0 } }).sandboxes
}

// One authenticated Azure WebSocket per TCP connection. Keep HTTP streaming,
// upgrades and backpressure intact without exposing an ingress port on the VM.
async function forward(socket: Socket, client: Client, id: string, port: number) {
  const abort = new AbortController()
  socket.once("close", () => abort.abort())
  const tunnel = await client.startPortForward(id, port, { abortSignal: abort.signal })
  try {
    const send = async () => {
      for await (const chunk of socket.iterator({ destroyOnReturn: false })) await tunnel.write(chunk)
    }
    const receive = async () => {
      for await (const chunk of tunnel.read()) {
        if (!socket.write(chunk)) await once(socket, "drain", { signal: abort.signal })
      }
      socket.end()
    }
    // A local FIN ends the request, not the response. Azure has no write-only
    // shutdown, so let the remote end finish and bound idle half-open sockets.
    const sending = send().then(() => {
      if (!socket.destroyed) socket.setTimeout(120_000, () => socket.destroy())
    }).catch(() => socket.destroy())
    await receive()
    socket.destroySoon()
    await sending
  } finally {
    await tunnel.close()
  }
}

async function listen(client: Client, id: string, port: number, expire: () => void) {
  const sockets = new Set<Socket>()
  // Another worker may release the VM. Retire unused local listeners independently.
  const timer = setTimeout(() => {
    if (!sockets.size) expire()
  }, 600_000).unref()
  const server = createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket)
    socket.on("error", () => socket.destroy())
    socket.once("close", () => {
      sockets.delete(socket)
      if (!sockets.size) timer.refresh()
    })
    void forward(socket, client, id, port).catch(() => socket.destroy())
  })
  const close = () => {
    clearTimeout(timer)
    server.close()
    for (const socket of sockets) socket.destroy()
  }
  try {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Missing Azure forwarding address")
    return { endpoint: `http://127.0.0.1:${address.port}`, close, timer, id }
  } catch (error) {
    close()
    throw error
  }
}

export class AzureSandboxProvider implements SandboxProvider {
  private readonly listeners = new Map<string, ReturnType<typeof listen>>()
  private readonly shutdown = new AbortController()
  private readonly publicKey: string

  constructor(
    private readonly config: AppConfig,
    private readonly settings: AzureConfig,
    private readonly countBound = async () => 0,
    private readonly runtimeSettings?: RuntimeSettings,
    private readonly client: Client = azureClient(settings),
  ) {
    const key = bindSigningKey(config.runnerBindPrivateKey)
    if (!key) throw new Error("Azure requires a runner signing key")
    this.publicKey = createPublicKey(key).export({ type: "spki", format: "pem" }).toString()
  }

  private async runner(sandboxId: string, id: string) {
    this.shutdown.signal.throwIfAborted()
    let pending = this.listeners.get(sandboxId)
    if (!pending) {
      pending = listen(this.client, id, this.config.sandboxRunnerPort, () => {
        if (this.listeners.get(sandboxId) === pending) void this.disconnect(sandboxId)
      })
      this.listeners.set(sandboxId, pending)
      void pending.catch(() => {
        if (this.listeners.get(sandboxId) === pending) this.listeners.delete(sandboxId)
      })
    }
    const listener = await pending
    if (listener.id !== id) throw new Error("Azure sandbox binding changed unexpectedly")
    this.shutdown.signal.throwIfAborted()
    listener.timer.refresh()
    return { endpoint: listener.endpoint, headers: { [RUNNER_SANDBOX_ID_HEADER]: sandboxId } }
  }

  // The runner needs its identity before Azure assigns an ID. Use a unique
  // launch label so another replica can reconnect without a local port or key.
  private async lookup(sandboxId: string, abortSignal: AbortSignal) {
    if (!/^aca-[a-f0-9-]{36}$/.test(sandboxId)) throw new Error("Not an Azure sandbox binding")
    let match: Sandbox | undefined
    for await (const vm of this.client.list({ labels: { moyai: sandboxId }, abortSignal })) {
      if (vm.labels?.moyai !== sandboxId) continue
      if (match) throw new Error("Ambiguous Azure sandbox binding")
      match = vm
    }
    return match
  }

  allocate(sessionId: string, blueprint: Blueprint, signal?: AbortSignal): Promise<AllocatedSandbox> {
    return withSpan("moyai.sandbox.allocate", {
      "moyai.session_id": sessionId,
      "moyai.blueprint_id": blueprint.id,
      "moyai.runtime_profile": blueprint.runtimeProfile,
      "moyai.sandbox.provider": "azure",
      "moyai.sandbox.from_warm_pool": false,
    }, async span => {
      const allocated = await this.start(blueprint, signal)
      span.setAttribute("moyai.sandbox.id", allocated.sandboxId)
      return allocated
    })
  }

  private async start(blueprint: Blueprint, signal?: AbortSignal): Promise<AllocatedSandbox> {
    if (blueprint.id !== "portable-default" || blueprint.pluginSource || blueprint.network || blueprint.security || blueprint.placement) {
      throw new Error("Azure supports only portable-default, not Kubernetes sandbox plugins or placement policies")
    }
    const runtime = await this.runtimeSettings?.current().catch(() => this.runtimeSettings?.snapshot())
    const readySeconds = runtime?.openSandboxReadyTimeoutSeconds ?? this.config.openSandboxReadyTimeoutSeconds
    const abortSignal = AbortSignal.any([
      this.shutdown.signal, AbortSignal.timeout(readySeconds * 1000), ...(signal ? [signal] : []),
    ])
    const sandboxId = `aca-${randomUUID()}`
    const origins = await allowedCheckpointOrigins(this.config)
    abortSignal.throwIfAborted()
    const vm = await this.client.create({
      labels: { moyai: sandboxId },
      sourcesRef: { diskImage: { id: this.settings.diskImageId, isPublic: false } },
      resources: { cpu: blueprint.cpuLimit, memory: blueprint.memoryLimit },
      customerVnetConnectionName: this.settings.vnetConnection,
      entrypoint: ["node", "/app/packages/runner/dist/index.js"], cmd: [],
      environment: {
        ...(this.config.otelEndpoint ? {
          OTEL_EXPORTER_OTLP_ENDPOINT: this.config.otelEndpoint,
          OTEL_METRICS_EXPORTER: "none",
          OTEL_SERVICE_NAME: "moyai-runner",
        } : {}),
        ...blueprint.env, HOME: "/workspace", PORT: String(this.config.sandboxRunnerPort),
        MOYAI_PUBLIC_URL: this.config.publicUrl, MOYAI_INTERNAL_URL: this.config.internalUrl,
        MOYAI_ALLOWED_CHECKPOINT_ORIGINS: origins.join(","),
        MOYAI_RUNNER_BIND_PUBLIC_KEY: this.publicKey,
        OPENSANDBOX_ID: sandboxId, MOYAI_RUNNER_REQUIRE_SANDBOX_ID: "true",
      },
      // Moyai checkpoints and releases idle sessions. Bound orphan lifetime even
      // when the worker dies between creation and persisting the binding.
      lifecycle: { autoSuspend: { enabled: false }, autoDelete: {
        enabled: true, trigger: "AfterCreation", deleteIntervalSeconds: 86400,
      } },
    }, { abortSignal }).catch(async error => {
      const existing = await this.lookup(sandboxId, AbortSignal.timeout(10_000)).catch(() => undefined)
      if (!existing) throw error
      return existing
    })
    try {
      let current = vm
      while (current.state === "Creating" || !current.state) {
        await delay(500, undefined, { signal: abortSignal })
        current = await this.client.get(vm.id, { abortSignal })
      }
      if (current.state !== "Running") throw new Error(`Azure sandbox failed to start: ${current.state}`)
      const runner = await this.runner(sandboxId, vm.id)
      for (;;) {
        abortSignal.throwIfAborted()
        const probe = AbortSignal.any([abortSignal, AbortSignal.timeout(5000)])
        const response = await fetch(`${runner.endpoint}/health`, { signal: probe, redirect: "error" }).catch(() => null)
        await response?.body?.cancel()
        abortSignal.throwIfAborted()
        if (response?.ok) return { ...runner, sandboxId, fromWarmPool: false, profile: blueprint.runtimeProfile }
        await delay(500, undefined, { signal: abortSignal })
      }
    } catch (error) {
      await this.disconnect(sandboxId)
      await this.remove(vm.id).catch(() => {
        console.warn(`Failed to delete Azure sandbox ${vm.id} after startup failure. Check the sandbox group for an orphaned VM.`)
      })
      throw error
    }
  }

  async connect(sandboxId: string) {
    const vm = await this.lookup(sandboxId, AbortSignal.timeout(15_000))
    if (!vm) throw new StaleSandboxError(sandboxId, "Azure sandbox unavailable")
    if (!vm.state || vm.state === "Creating") throw new SandboxNotReady("Azure sandbox is starting")
    if (vm.state !== "Running") throw new StaleSandboxError(sandboxId, `Azure sandbox state: ${vm.state}`)
    return this.runner(sandboxId, vm.id)
  }

  checkActivity(endpoint: string, headers?: Record<string, string>) {
    return checkRunnerActivity(endpoint, headers)
  }

  private async disconnect(sandboxId: string) {
    const pending = this.listeners.get(sandboxId)
    this.listeners.delete(sandboxId)
    if (pending) await pending.then(listener => listener.close(), () => {})
  }

  private async remove(id: string) {
    try {
      await this.client.delete(id, { abortSignal: AbortSignal.timeout(15_000) })
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 404) throw error
    }
  }

  async release(sandboxId: string) {
    await withSpan("moyai.sandbox.release", { "moyai.sandbox.id": sandboxId, "moyai.sandbox.provider": "azure" }, async () => {
      await this.disconnect(sandboxId)
      const vm = await this.lookup(sandboxId, AbortSignal.timeout(15_000))
      if (vm) await this.remove(vm.id)
    })
  }

  async status(): Promise<PoolStatus> {
    const boundActive = await this.countBound()
    return { provider: "azure", profile: "portable", warmAvailable: 0, boundActive, totalCapacity: boundActive }
  }

  async close() {
    this.shutdown.abort()
    await Promise.all([...this.listeners.keys()].map(id => this.disconnect(id)))
  }
}
