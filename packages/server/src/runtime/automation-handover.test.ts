import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { AutomationSchema } from "@moyai/shared"
import { createRunnerApp } from "@moyai/runner"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import { runnerBindKeys } from "./runner-bind.fixture.js"

it("never runs a new person's condition script in the workspace of a run the previous person started", async t => {
  const dir = await mkdtemp(join(tmpdir(), "moyai-handover-"))
  const { privateKey, publicKey } = runnerBindKeys()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const attempt = async (name: string, change: { ownerId?: string; editedBy?: string; conditionScript?: null } = {}, unrecorded = false) => {
    const runner = createRunnerApp({ workspaceDir: join(dir, name), bindPublicKey: publicKey })
    const url = await runner.listen({ host: "127.0.0.1", port: 0 })
    const { app, store, orchestrator, scheduler } = await createServer({ config: loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_SANDBOX_ENDPOINTS: url, MOYAI_RUNNER_BIND_PRIVATE_KEY: privateKey, LITELLM_API_KEY: "test-local-key",
    }) })
    try {
      const at = "2026-01-01T00:00:00.000Z"
      const auto = AutomationSchema.parse({ id: "auto-" + name, name: "Sweep", ownerId: "ana", triggerType: "cron", cronExpression: "0 9 * * *",
        prompt: "Ana's work", conditionScript: "exit 1", createdAt: at, updatedAt: at })
      await store.upsertAutomation(auto)
      const marker = join(dir, name + "-marker")
      const edited = { ...auto, conditionScript: `touch '${marker}'; exit 1`, updatedAt: "2026-01-01T00:00:01.000Z", ...change }
      // The edit lands while the admitted run is being prepared.
      const internals = orchestrator as unknown as { getHarness(id: string): unknown }
      const getHarness = internals.getHarness.bind(orchestrator)
      internals.getHarness = id => { void store.upsertAutomation(edited); return getHarness(id) }
      const turnStart = store.turnStart.bind(store)
      // As an older server starts one, without saying whose work it is.
      if (unrecorded) store.turnStart = async (...args) => ({ ...(await turnStart(...args))!, othersWork: undefined })
      const sessionId = await scheduler.trigger(auto)
      assert.ok(sessionId)
      const finished = async () => (await store.listRuns(sessionId)).find(run => run.finishedAt)
      for (let n = 0; n < 500 && !await finished(); n++) await new Promise(resolve => setTimeout(resolve, 20))
      const run = await finished()
      assert.ok(run, "the run ends")
      assert.equal(run.initiatorUserId, "ana")
      return { ran: existsSync(marker), status: run.status, error: run.error }
    } finally {
      await app.close()
      await runner.close()
    }
  }
  // The same person's edit still applies, which also shows the script really runs here.
  assert.equal((await attempt("same")).ran, true)
  const stopped = await attempt("handover", { ownerId: "ben" })
  assert.deepEqual([stopped.ran, stopped.status], [false, "failed"])
  assert.match(stopped.error ?? "", /now runs as someone else/)
  // Someone else changed the work of a bot Ana lends. It still runs as her, but this run was for her own work.
  for (const [name, change, unrecorded] of [["edited", {}, false], ["unrecorded", {}, true], ["removed", { conditionScript: null }, false]] as const) {
    const edited = await attempt(name, { editedBy: "ben", ...change }, unrecorded)
    assert.deepEqual([edited.ran, edited.status], [false, "failed"], name)
    assert.match(edited.error ?? "", /Someone else changed this automation while the run waited/)
  }
})
