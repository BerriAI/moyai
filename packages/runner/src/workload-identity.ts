import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { fileURLToPath } from "node:url"
import { reveal, type Secret, type WorkloadIdentityDenial } from "@moyai/shared"
import { GRANT_FILE_ENV } from "./oidc-cli.js"
import { agentDirectoryMode, agentFileMode } from "./agent-isolation.js"
import { listenOnLoopback, newPlaceholder, readRequestBody } from "./loopback-relay.js"

// A token request names an audience and a few subject keys.
const requestBytes = 8 * 1024

type TurnGrant = { url: string; capability: Secret; expiresAt: number }

/**
 * Maintains the sandbox-local side of workload identity: a `moyai-oidc` CLI on
 * PATH for every process in the sandbox, and a grant file with the active
 * turn's denial reason or a loopback address and placeholder. The loopback
 * relay swaps the placeholder for the sealed token-minting capability.
 */
export class WorkloadIdentityLease {
  private readonly dir = mkdtempSync(join(tmpdir(), "moyai-oidc-"))
  private readonly file = join(this.dir, "grant.json")
  private readonly binDir = join(this.dir, "bin")
  private active?: { grant: TurnGrant; placeholder: string }
  private readonly relay = createServer(async (request, response) => {
    try {
      const received = await readRequestBody(request, requestBytes)
      if (!received) {
        response.writeHead(413, { "content-type": "application/json", connection: "close" }).end(JSON.stringify({ error: "The token request is too large." }))
        return
      }
      const body = JSON.parse(received.toString("utf8")) as { capability?: unknown }
      const active = this.active
      if (request.method !== "POST" || !active || body.capability !== active.placeholder) {
        response.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "No workload identity grant is active." }))
        return
      }
      const upstream = await fetch(active.grant.url, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, capability: reveal(active.grant.capability) }),
        signal: AbortSignal.timeout(30_000), redirect: "error",
      })
      response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" })
        .end(Buffer.from(await upstream.arrayBuffer()))
    } catch {
      if (!response.headersSent) response.writeHead(502, { "content-type": "application/json" })
      response.end(JSON.stringify({ error: "The Moyai server could not be reached to mint an identity token." }))
    }
  })
  private readonly listening = listenOnLoopback(this.relay)

  constructor(cliPath = fileURLToPath(new URL("./oidc-cli.js", import.meta.url))) {
    chmodSync(this.dir, agentDirectoryMode)
    mkdirSync(this.binDir)
    if (/['\r\n]/.test(cliPath)) throw new Error("Invalid moyai-oidc CLI path")
    const script = join(this.binDir, "moyai-oidc")
    writeFileSync(script, `#!/bin/sh\nexec node '${cliPath}' "$@"\n`, { mode: 0o755 })
    chmodSync(script, 0o755)
    this.relay.unref()
  }

  /** Exposes the CLI and grant location to an environment inherited by sandbox processes. */
  install(env: NodeJS.ProcessEnv): void {
    env[GRANT_FILE_ENV] = this.file
    const stale = new RegExp(`moyai-oidc-[^${delimiter}]*[/\\\\]bin$`)
    const entries = (env.PATH ?? "").split(delimiter).filter(entry => entry && !stale.test(entry))
    env.PATH = [this.binDir, ...entries].join(delimiter)
  }

  async begin(grant: TurnGrant | undefined, denial?: WorkloadIdentityDenial): Promise<void> {
    const port = grant && await this.listening
    this.active = grant && { grant, placeholder: newPlaceholder() }
    const state = this.active
      ? { url: `http://127.0.0.1:${port}/`, capability: this.active.placeholder, expiresAt: grant!.expiresAt }
      : denial && { denial }
    if (!state) return this.end()
    const staging = `${this.file}.tmp`
    writeFileSync(staging, JSON.stringify(state), { mode: agentFileMode })
    renameSync(staging, this.file)
  }

  end(): void {
    this.active = undefined
    rmSync(this.file, { force: true })
  }

  close(): void {
    this.active = undefined
    this.relay.close()
    this.relay.closeAllConnections()
    rmSync(this.dir, { recursive: true, force: true })
  }
}
