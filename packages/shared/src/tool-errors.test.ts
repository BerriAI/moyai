import assert from "node:assert/strict"
import { it } from "node:test"
import { mcpErrorTextForCaller } from "./tool-errors.js"

it("keeps a connector's error text for the caller and drops everything from a credential marker on", () => {
  assert.equal(mcpErrorTextForCaller("  parse error at line 1, col 46: unexpected $end\nhint: close the brace\u0000 "),
    "parse error at line 1, col 46: unexpected $end\nhint: close the brace")
  assert.equal(mcpErrorTextForCaller("cursor expired. Authorization: Bearer abc\nsk-live-123"), "cursor expired.")
  assert.equal(mcpErrorTextForCaller("request failed with ghp_abcdef123456"), "request failed with")
  assert.equal(mcpErrorTextForCaller("x".repeat(3000))?.length, 2000)
  assert.equal(mcpErrorTextForCaller(" \n"), undefined)
  assert.equal(mcpErrorTextForCaller({ message: "x" }), undefined)
})
