import assert from "node:assert/strict"
import { it } from "node:test"
import { artifactResultErrorClass, shareArtifactDenial, shareArtifactOutcome } from "./artifact-tool-errors.js"

const response = (id: number | string, result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result })
const errorResult = (text: string) => ({ isError: true, content: [{ type: "text", text }] })

it("reports share denials only a person can clear as plain outcomes", () => {
  const cases = [
    ["artifact.visibility_denied", "Public links are disabled on this gateway", /gateway admin review the sharing settings/],
    ["artifact.auth_expired", "LiteLLM MCP authentication expired. Sign in again before retrying.", /sign in to LiteLLM again/],
    ["artifact.credential_rejected", "LiteLLM rejected the configured MCP credential.", /gateway administrator update the configured MCP credential/],
  ] as const
  for (const [errorClass, detail, recovery] of cases) {
    const denial = shareArtifactDenial(errorClass, detail)
    assert.ok(denial, errorClass)
    assert.equal(denial.isError, false)
    const [{ text }] = denial.content
    assert.match(text, new RegExp(`^\\[${errorClass.slice("artifact.".length)}\\] The artifact was not shared\\.`))
    assert.ok(text.includes(detail))
    assert.match(text, /Do not retry/)
    assert.match(text, recovery)
  }
})

it("keeps real faults and agent-correctable refusals as tool errors", () => {
  for (const errorClass of [
    "artifact.unauthorized", "artifact.not_found_or_inaccessible", "artifact.rate_limited",
    "artifact.request_rejected", "artifact.upstream_error", "artifact.upload_unavailable", "artifact.upload_missing",
    undefined,
  ] as const) {
    assert.equal(shareArtifactDenial(errorClass, "detail"), undefined)
  }
})

it("rewrites a visibility-denied share result to a non-error outcome", () => {
  const denied = "An admin has turned sharing off for this gateway"
  assert.equal(artifactResultErrorClass(denied), "artifact.visibility_denied")
  const outcome = JSON.parse(shareArtifactOutcome(response(7, errorResult(denied)), 7)) as {
    id: number; result: { isError: boolean; content: [{ type: string; text: string }] }
  }
  assert.equal(outcome.id, 7)
  assert.equal(outcome.result.isError, false)
  assert.match(outcome.result.content[0].text, /^\[visibility_denied\] The artifact was not shared\./)
  assert.ok(outcome.result.content[0].text.includes(denied))
})

it("passes through everything that is not a person-only share denial", () => {
  const denied = "Public links are disabled on this gateway"
  for (const data of [
    "not json",
    response(8, errorResult(denied)), // mismatched request ID
    response(7, { isError: false, content: [{ type: "text", text: denied }] }),
    response(7, errorResult("Artifact not found.")),
    response(7, errorResult("Too many uploads. Try again later.")),
    response(7, { isError: true, content: [{ type: "text", text: denied }, { type: "text", text: "second block" }] }),
    response(7, { isError: true, content: [{ type: "image", data: "", mimeType: "image/png" }] }),
  ]) {
    assert.equal(shareArtifactOutcome(data, 7), data)
  }
})
