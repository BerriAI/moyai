import assert from "node:assert/strict"
import { it } from "node:test"
import { mcpErrorTextForCaller, safeMcpErrorDetail } from "./tool-errors.js"

it("keeps a connector's error text for the caller and drops everything from a credential marker on", () => {
  assert.equal(mcpErrorTextForCaller("  parse error at line 1, col 46: unexpected $end\nhint: close the brace\u0000 "),
    "parse error at line 1, col 46: unexpected $end\nhint: close the brace")
  assert.equal(mcpErrorTextForCaller("cursor expired. Authorization: Bearer abc\nsk-live-123"), "cursor expired.")
  assert.equal(mcpErrorTextForCaller("request failed with ghp_abcdef123456"), "request failed with")
  for (const leak of [
    'upstream failed: {"password":"hunter2"}', "upstream failed: {'api_key' : 'hunter2'}",
    "upstream failed: client_secret=hunter2", "upstream failed: X-Auth-Token: hunter2",
    "upstream failed: connect postgres://svc:hunter2@db.internal/app", 'upstream failed: {"credentials": "hunter2"}',
    "upstream failed: Bearer: hunter2",
  ]) {
    const text = mcpErrorTextForCaller(leak) ?? ""
    assert.ok(text.startsWith("upstream failed"), leak)
    assert.ok(!text.includes("hunter2"), leak)
  }
  assert.equal(mcpErrorTextForCaller("Team not found: see https://linear.app/docs at 10:30 or mail a@b.co"),
    "Team not found: see https://linear.app/docs at 10:30 or mail a@b.co")
  for (const kept of [
    "max_tokens: 9000 exceeds the limit of 4096", "page_token: expired, start again", "nextPageToken=abc is not valid",
    "reauthorization: required for this workspace",
  ]) assert.equal(mcpErrorTextForCaller(kept), kept)
  assert.equal(mcpErrorTextForCaller("rejected, client_secret=hunter2"), "rejected,")
  assert.equal(mcpErrorTextForCaller("plan=basic: unsupported, use plan=pro"), "plan=basic: unsupported, use plan=pro")
  assert.equal(safeMcpErrorDetail("client_secret=hunter2"), undefined)
  assert.equal(safeMcpErrorDetail("cursor expired. X-Api-Key: hunter2"), "cursor expired.")
  // A long colon run after :// with no @ must not backtrack.
  assert.equal(mcpErrorTextForCaller("bad url x://" + ":a".repeat(200_000))?.length, 2000)
  assert.equal(mcpErrorTextForCaller("x".repeat(3000))?.length, 2000)
  assert.equal(mcpErrorTextForCaller(" \n"), undefined)
  assert.equal(mcpErrorTextForCaller({ message: "x" }), undefined)
})
