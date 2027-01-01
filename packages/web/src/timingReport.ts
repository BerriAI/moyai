import { LONG_TASKS, SLOW_INPUTS, SLOW_MS, unmeasured, type Device, type Doing, type TimingSnapshot } from "./timing"

// Kept apart from the recorder: only Settings reads the report, so its words stay out of the app's first load.

const doingWords: Record<Doing, string> = {
  load: "while loading", session_open: "while opening a session", menu_open: "while opening the menu", send: "while sending",
  typing: "while typing", tap: "after a tap", back: "after going back", idle: "with no input",
}

/** The timings as plain text, to read on the device or copy to someone else. */
export function timingReport({ load, sessions, worstInput, slowInputs, longTasks, worstTask, entries }: TimingSnapshot, device: Device): string {
  const lines = ["Moyai speed on this device"]
  lines.push([
    device.cores && `${device.cores} cores`, device.memoryGb && `${device.memoryGb} GB memory`, device.connection,
    device.phone ? "phone layout" : "wide layout", sessions !== undefined && `${sessions} sessions`,
  ].filter(Boolean).join(", "))
  if (device.unmeasured.length) lines.push(`Not measured by this browser: ${device.unmeasured.join(", ")}`)
  const loaded = [
    load.paint !== undefined && `first paint ${load.paint} ms`, load.content !== undefined && `content ${load.content} ms`,
    load.usable !== undefined && `usable ${load.usable} ms`,
  ].filter(Boolean)
  lines.push(loaded.length ? `Load: ${loaded.join(", ")}` : "Load: not measured")
  // A browser that cannot measure inputs or tasks has none to report, which must not read as having had none.
  const inputs = !device.unmeasured.includes(SLOW_INPUTS), tasks = !device.unmeasured.includes(LONG_TASKS)
  if (inputs) lines.push(`Slowest input ${worstInput ? `${worstInput} ms` : `under ${SLOW_MS} ms`}.`)
  if (inputs || tasks) lines.push(`Over ${SLOW_MS} ms: ${[
    inputs && `${slowInputs} inputs`, tasks && `${longTasks} long tasks${worstTask ? `, longest ${worstTask} ms` : ""}`,
  ].filter(Boolean).join(", ")}.`)
  if (entries.length) lines.push("")
  for (const entry of entries) {
    const at = `+${(entry.at / 1000).toFixed(1)}s`
    if (entry.kind === "session_open") {
      const waited = entry.request !== undefined && entry.network !== undefined
        ? `: request ${entry.request}, network ${entry.network}${entry.parse === undefined ? "" : `, parse ${entry.parse}`}, `
          + `draw ${Math.max(0, entry.first - entry.request - entry.network - (entry.parse ?? 0))}`
        : ""
      lines.push(`${at} open session (${entry.from}${entry.cached ? ", cached" : ""}) first message ${entry.first} ms, `
        + `${entry.full === undefined ? "left before all was drawn" : `all ${entry.full} ms`}${waited}`
        + [
          entry.kb !== undefined && `${entry.kb} KB (${entry.wireKb} KB sent)`,
          entry.events !== undefined && `${entry.events} events`, entry.rows !== undefined && `${entry.rows} rows`,
        ].filter(Boolean).map(part => `; ${part}`).join(""))
    } else if (entry.kind === "menu_open" || entry.kind === "send") lines.push(`${at} ${entry.kind === "send" ? "send" : "open menu"} ${entry.ms} ms`)
    else if (entry.kind === "slow_input") lines.push(`${at} slow input ${entry.ms} ms (${entry.event}) ${doingWords[entry.doing]}`)
    else lines.push(`${at} long task ${entry.ms} ms ${doingWords[entry.doing]}`)
  }
  return lines.join("\n")
}

export function deviceNow(): Device {
  const device = navigator as Navigator & { deviceMemory?: number; connection?: { effectiveType?: string } }
  return {
    cores: device.hardwareConcurrency, memoryGb: device.deviceMemory, connection: device.connection?.effectiveType,
    phone: window.matchMedia?.("(max-width: 720px)").matches ?? false, unmeasured,
  }
}
