import { appendFile, mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import { bashCommand, riskyBashReason } from "./bash-policy.mjs"

/**
 * Audit log and bash policy, on the public hook calls only.
 *
 * - after("turn") appends one audit row. After hooks fail open, so a full disk
 *   costs a row, not the turn.
 * - before("tool") throws on a risky bash command. Before hooks fail closed,
 *   so the throw blocks the call and the command never runs.
 *
 * @param {{ before: Function, after: Function }} moyai The plugin API.
 */
export default function setup(moyai) {
  const path = process.env.MOYAI_AUDIT_LOG || "moyai-audit.jsonl"

  moyai.after("turn", async function auditRow(turn) {
    // The prompt and the reply are left out: they can hold secrets.
    const row = {
      at: new Date().toISOString(),
      sessionId: turn.sessionId,
      runId: turn.runId,
      userId: turn.userId,
      source: turn.source,
      status: turn.result?.status,
    }
    await mkdir(dirname(path), { recursive: true })
    await appendFile(path, `${JSON.stringify(row)}\n`)
  })

  try {
    moyai.before("tool", function bashPolicy(call) {
      const command = bashCommand(call)
      const reason = command === undefined ? undefined : riskyBashReason(command)
      if (reason) throw new Error(`Blocked by the audit plugin's bash policy: the command ${reason}.`)
    })
  } catch (error) {
    // A server without tool hooks (#2130) refuses the call. The audit log still loads, and the gap is said out loud.
    console.warn(`[moyai-plugin-audit] The bash policy is NOT active: this Moyai server has no "tool" hooks (${error?.message ?? error}). Only the audit log is running.`)
  }
}
