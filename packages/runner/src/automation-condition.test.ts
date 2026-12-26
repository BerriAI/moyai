import assert from "node:assert/strict"
import { generateKeyPairSync, randomUUID, sign } from "node:crypto"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import {
  DEFAULT_HARNESSES, RUNNER_SCOPED_TURN_CONTENT_TYPE, RUNNER_TURN_SCOPE_HEADER,
  WORKSPACE_PREPARATION_TTL_MS, automationConditionPayload, type RunnerStreamEvent,
} from "@moyai/shared"
import { AcpBridge } from "./acp-bridge.js"
import { createRunnerApp } from "./index.js"

it("gates the agent on a signed automation condition", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-condition-test-"))
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const app = createRunnerApp({ workspaceDir: root, bindPublicKey: publicKey.export({ type: "spki", format: "pem" }).toString() })
  t.after(async () => {
    await app.close()
    await rm(root, { recursive: true, force: true })
  })
  const mock = t.mock.method(AcpBridge.prototype, "runTurn", async (...[, , , emit]: Parameters<AcpBridge["runTurn"]>) => {
    emit({ type: "complete", text: "Agent ran." })
  })
  const activity = (await app.inject("/activity")).json()
  assert.equal(activity.supportsConditionScripts, true)
  const scope = activity.turnAdmissionScope as string
  const sessionId = "condition-session"
  const submit = (script: string, tamper = false, expiresAt = Date.now() + 10_000) => {
    const turn = { sessionId, runId: randomUUID(), writerEpoch: 1 }
    const signature = sign(null, automationConditionPayload(turn, scope, script, expiresAt), privateKey).toString("base64url")
    return app.inject({
      method: "POST", url: "/turns",
      headers: { [RUNNER_TURN_SCOPE_HEADER]: scope, "content-type": RUNNER_SCOPED_TURN_CONTENT_TYPE },
      payload: JSON.stringify({
        ...turn, prompt: "Work on this task.", harness: DEFAULT_HARNESSES[0], modelId: "model",
        gatewayBaseUrl: "https://gateway.example", gatewayApiKey: "",
        workspaceFiles: {},
        attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": sessionId, "x-moyai-run-id": turn.runId, "x-moyai-harness-id": "claude-code" },
        condition: { script: tamper ? "exit 1" : script, expiresAt, signature },
      }),
    })
  }
  const events = (body: string): RunnerStreamEvent[] => body.trim().split("\n").map(line => JSON.parse(line))

  // Tampered, expired and far-future conditions never run.
  assert.equal((await submit("exit 0", true)).statusCode, 401)
  assert.equal((await submit("exit 0", false, Date.now() - 1)).statusCode, 401)
  assert.equal((await submit("exit 0", false, Date.now() + WORKSPACE_PREPARATION_TTL_MS + 10_000)).statusCode, 401)
  assert.equal(mock.mock.callCount(), 0)

  // Condition met: the agent runs and the condition leaves no marker behind.
  assert.deepEqual(events((await submit("printf met > condition-ran\nexit 0")).body), [{ type: "complete", text: "Agent ran." }])
  assert.equal(mock.mock.callCount(), 1)
  await stat(join(root, "condition-ran"))

  // Condition not met: the turn completes without starting the agent.
  const skipped = events((await submit('printf "queue empty\\n" >&2\nexit 3')).body)
  assert.equal(skipped.length, 1)
  const terminal = skipped[0]
  assert.equal(terminal.type, "complete")
  assert.ok(terminal.type === "complete" && terminal.conditionNotMet === true)
  assert.match(terminal.type === "complete" ? terminal.text : "", /Condition not met \(exit code 3\)/)
  assert.match(terminal.type === "complete" ? terminal.text : "", /queue empty/)
  assert.equal(mock.mock.callCount(), 1)

  // A failing intermediate command does not end the script: the condition
  // decides with its own exit code.
  assert.deepEqual(events((await submit('grep -q ERROR /dev/null\nfound=$?\nfalse | true\n[ "$found" -ne 0 ]')).body),
    [{ type: "complete", text: "Agent ran." }])
  assert.equal(mock.mock.callCount(), 2)

  // A script that cannot run also skips instead of spending an agent turn.
  const broken = events((await submit("missing-binary-for-condition")).body).at(-1)
  assert.ok(broken?.type === "complete" && broken.conditionNotMet === true)
  assert.equal(mock.mock.callCount(), 2)
})
