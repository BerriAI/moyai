import { execFile } from "node:child_process"
import { join } from "node:path"
import type { RunnerTurnRequest } from "@moyai/shared"
import { isolatedHarness } from "./agent-isolation.js"

export const claudeSettingsFile = ".claude/settings.json"

// The read, merge and write all run as the agent principal so the settings file
// keeps the ownership and modes of harness-authored workspace files.
const mergeScript = `
const fs = require("node:fs")
const path = require("node:path")
const { file, settings } = JSON.parse(fs.readFileSync(0, "utf8"))
const plain = value => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const merge = (base, override) => {
  if (!plain(base) || !plain(override)) return override
  const merged = { ...base }
  for (const [key, value] of Object.entries(override)) merged[key] = merge(base[key], value)
  return merged
}
let existing = {}
try {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"))
  if (plain(parsed)) existing = parsed
} catch {}
fs.mkdirSync(path.dirname(file), { recursive: true })
const stage = file + ".moyai-stage"
fs.writeFileSync(stage, JSON.stringify(merge(existing, settings), null, 2) + "\\n")
fs.renameSync(stage, file)
`

/**
 * Merges deployment-managed Claude Code settings into the workspace
 * .claude/settings.json before the claude-code harness starts. Plain objects
 * merge recursively; everything else (scalars, arrays) is replaced by the
 * configured value, so the deployment wins on conflicts while unrelated
 * workspace-authored settings survive.
 */
export async function applyClaudeSettings(
  turn: Pick<RunnerTurnRequest, "claudeSettings" | "harness">,
  directory: string,
  signal: AbortSignal,
): Promise<void> {
  const settings = turn.claudeSettings
  if (!settings || Object.keys(settings).length === 0 || turn.harness.id !== "claude-code") return
  const writer = isolatedHarness(process.execPath, ["-e", mergeScript])
  await new Promise<void>((resolve, reject) => {
    const child = execFile(writer.executable, writer.args, { cwd: directory, env: {}, signal },
      error => error ? reject(new Error("Could not write Claude Code settings")) : resolve())
    child.stdin?.on("error", reject)
    child.stdin?.end(JSON.stringify({ file: join(directory, claudeSettingsFile), settings }))
  })
}
