import { execFile, execFileSync } from "node:child_process"
import { accessSync, constants } from "node:fs"
import { delimiter, isAbsolute, join } from "node:path"
import { promisify } from "node:util"

export const control = "/usr/local/bin/moyai-agent-isolation"
const exec = promisify(execFile)
export const agentIsolation = process.env.MOYAI_ISOLATE_HARNESS === "true"
export const agentFileMode = agentIsolation ? 0o640 : 0o600
export const agentDirectoryMode = agentIsolation ? 0o750 : 0o700

export const workspaceGitExecutable = agentIsolation ? control : "git"

export async function resetAgent({ preserveHome = false } = {}) {
  if (!agentIsolation) return
  try {
    await exec(control, [preserveHome ? "stop" : "reset"], { timeout: 10_000, env: {} })
  } catch {
    throw new Error(preserveHome ? "Could not stop the isolated agent UID." : "Could not clear the isolated agent UID and home.")
  }
}

export function isolatedHarness(executable: string, args: string[]) {
  if (!agentIsolation) return { executable, args }
  if (isAbsolute(executable)) return { executable: control, args: ["exec", executable, ...args] }
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(directory)) continue
    const candidate = join(directory, executable)
    try {
      accessSync(candidate, constants.X_OK)
      return { executable: control, args: ["exec", candidate, ...args] }
    } catch {}
  }
  throw new Error("Isolated harness executable is unavailable.")
}

export function signalIsolatedHarness(group: number, signal: "SIGTERM" | "SIGKILL"): boolean {
  try {
    execFileSync(control, ["signal", String(group), signal === "SIGTERM" ? "TERM" : "KILL"], { timeout: 1_000, env: {} })
    return true
  } catch {
    return false
  }
}

// The agent drives the desktop browser, but same-principal agent resets must keep its tabs.
export const browserUid = 1003
export const browserExecutable = "/usr/local/bin/moyai-agent-chromium"
export const browserProfile = "/home/moyai-browser/profile"
export const browserDownloads = "/home/moyai-browser/downloads"

export async function prepareBrowser() {
  await exec(control, ["browser", "stop"], { timeout: 10_000, env: {} })
  await exec(control, ["browser", "exec", "/bin/mkdir", "-p", "-m", "700", browserProfile, browserDownloads], { timeout: 10_000, env: {} })
}

export async function resetBrowser() {
  try {
    await exec(control, ["browser", "reset"], { timeout: 10_000, env: {} })
  } catch {
    throw new Error("Could not clear the desktop browser UID and home.")
  }
}

// Clear the personal subscription CLI, its browser and its home.
export async function resetSubscription() {
  try {
    await exec(control, ["subscription", "reset"], { timeout: 10_000, env: {} })
  } catch {
    throw new Error("Could not clear the subscription UID and home.")
  }
}
