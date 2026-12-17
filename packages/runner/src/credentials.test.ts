import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import { test } from "node:test"
import { credentialCommand } from "./credentials.js"

test("a fresh shell receives the attachment and redacts output split across writes", async () => {
  const result = await credentialCommand(tmpdir(),
    `printf '%s' "\${QA_TOKEN%-token}"; printf '%s' "-\${QA_TOKEN#qa-}"`,
    "QA_TOKEN", "qa-token", AbortSignal.timeout(5000), async () => {})
  assert.equal(result.code, 0)
  assert.equal(result.output, "[REDACTED]")
})

test("a running credential command stops when its attachment is revoked", async () => {
  const result = credentialCommand(tmpdir(), "sleep 15", "QA_TOKEN", "qa-token", AbortSignal.timeout(8000),
    async () => { throw new Error("revoked") })
  await assert.rejects(result, /command stopped/)
})
