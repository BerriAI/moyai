import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { Client } from "../src/client"

test("CLI model choices respect the current harness and the server's draft default", async t => {
  const dir = await mkdtemp(join(tmpdir(), "moyai-models-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const client = new Client({ MOYAI_CONFIG_DIR: dir, MOYAI_URL: "http://127.0.0.1:8787" })
  const models = [{ id: "native-default", harnessIds: ["claude-code"] }, { id: "openai/gpt-5", harnessIds: ["codex"] }]
  t.mock.method(client, "get", async (path: string) => path === "/api/models" ? { models } : { defaults: { harnessId: "codex" } })
  assert.deepEqual(await client.models("claude-code"), ["native-default"])
  assert.deepEqual(await client.models("codex"), ["openai/gpt-5"])
  assert.deepEqual(await client.models(), ["openai/gpt-5"])
  assert.deepEqual(await client.models("hermes"), [])
  t.mock.method(client, "get", async () => ({ models: [{ id: "shared-model" }] }))
  assert.deepEqual(await client.models("claude-code"), ["shared-model"])
})
