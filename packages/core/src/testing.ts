import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, extname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { RequestPermissionRequest, SessionUpdate, StopReason } from "@agentclientprotocol/sdk"
import type { HarnessDefinition } from "./harness.js"

/**
 * One thing the fake harness does during a turn: send an ACP session update
 * (a plain string is an agent message chunk), or ask the client for permission.
 */
export type FakeStep =
  | string
  | SessionUpdate
  | { requestPermission: Omit<RequestPermissionRequest, "sessionId"> }

export interface FakeTurn {
  steps?: FakeStep[]
  /** Defaults to "end_turn". */
  stopReason?: StopReason
  /** Fail the prompt with this message after the steps. */
  error?: string
}

/** What the fake harness was asked, in order. */
export interface FakeRequest {
  method: "launch" | "initialize" | "session/new" | "session/load" | "session/set_config_option" | "session/set_model" | "session/prompt" | "session/cancel" | "permission"
  params: unknown
}

export interface FakeHarness extends HarnessDefinition {
  /** Everything the fake harness has been asked so far, across runs. */
  requests(): FakeRequest[]
  /** Removes the fake's temporary files. They are also removed when the process exits. */
  close(): void
}

// One exit listener for every fake, so a fake per test does not pile up listeners.
const open = new Set<string>()
let listening = false
function removeOnExit(dir: string): void {
  if (!listening) process.once("exit", () => { for (const left of open) rmSync(left, { recursive: true, force: true }) })
  listening = true
  open.add(dir)
}

/**
 * A harness that replays scripted ACP turns, so tests need no model.
 * It is a real ACP process, launched the same way as any other harness.
 * Each prompt plays the next turn; a prompt past the last turn fails.
 * With `models`, it offers an ACP model option (the first is current) and records the model a client selects.
 * Its script and log are files only the current user can read, so launch it as the user that created it.
 */
export function fakeHarness(options: { id?: string; turns: FakeTurn[]; models?: string[] }): FakeHarness {
  const dir = mkdtempSync(join(tmpdir(), "moyai-fake-harness-"))
  removeOnExit(dir)
  writeFileSync(join(dir, "script.json"), JSON.stringify({ turns: options.turns, models: options.models }))
  const log = join(dir, "requests.jsonl")

  // Run from source under tsx in this repo's own tests, from dist once built.
  const self = fileURLToPath(import.meta.url)
  const agent = join(dirname(self), `fake-harness-agent${extname(self)}`)
  const loader = extname(self) === ".ts" ? ["--import", import.meta.resolve("tsx")] : []

  return {
    id: options.id ?? "fake",
    launch: { executable: process.execPath, args: [...loader, agent, dir] },
    requests: () => existsSync(log)
      ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as FakeRequest)
      : [],
    close: () => {
      open.delete(dir)
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
