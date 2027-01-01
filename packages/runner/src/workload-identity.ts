import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { WorkloadIdentityDenial } from "@moyai/shared"
import { GRANT_FILE_ENV, type WorkloadIdentityGrant } from "./oidc-cli.js"
import { agentDirectoryMode, agentFileMode } from "./agent-isolation.js"

/**
 * Maintains the sandbox-local side of workload identity: a `moyai-oidc` CLI on
 * PATH for every process in the sandbox, and a grant file with the active
 * turn's sealed token-minting capability or denial reason.
 */
export class WorkloadIdentityLease {
  private readonly dir = mkdtempSync(join(tmpdir(), "moyai-oidc-"))
  private readonly file = join(this.dir, "grant.json")
  private readonly binDir = join(this.dir, "bin")

  constructor(cliPath = fileURLToPath(new URL("./oidc-cli.js", import.meta.url))) {
    chmodSync(this.dir, agentDirectoryMode)
    mkdirSync(this.binDir)
    if (/['\r\n]/.test(cliPath)) throw new Error("Invalid moyai-oidc CLI path")
    const script = join(this.binDir, "moyai-oidc")
    writeFileSync(script, `#!/bin/sh\nexec node '${cliPath}' "$@"\n`, { mode: 0o755 })
    chmodSync(script, 0o755)
  }

  /** Exposes the CLI and grant location to an environment inherited by sandbox processes. */
  install(env: NodeJS.ProcessEnv): void {
    env[GRANT_FILE_ENV] = this.file
    const stale = new RegExp(`moyai-oidc-[^${delimiter}]*[/\\\\]bin$`)
    const entries = (env.PATH ?? "").split(delimiter).filter(entry => entry && !stale.test(entry))
    env.PATH = [this.binDir, ...entries].join(delimiter)
  }

  begin(grant: WorkloadIdentityGrant | undefined, denial?: WorkloadIdentityDenial): void {
    const state = grant ?? (denial && { denial })
    if (!state) return this.end()
    const staging = `${this.file}.tmp`
    writeFileSync(staging, JSON.stringify(state), { mode: agentFileMode })
    renameSync(staging, this.file)
  }

  end(): void {
    rmSync(this.file, { force: true })
  }

  close(): void {
    rmSync(this.dir, { recursive: true, force: true })
  }
}
