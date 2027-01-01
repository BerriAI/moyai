import assert from "node:assert/strict"
import { it } from "node:test"
import { gatewayIdentityHeaders } from "./identity.js"

const config = { gatewayRequestTagsEnabled: true, gatewayExtraRequestTags: ["env:dev"] }

it("keeps the existing tags for sessions no automation or bot started", () => {
  assert.equal(gatewayIdentityHeaders(config, "codex", "s1")["x-litellm-tags"], "moyai,moyai-harness:codex,moyai-session:s1,env:dev")
  assert.equal(gatewayIdentityHeaders(config, "codex", "s1", { automationId: null, botId: null })["x-litellm-tags"],
    "moyai,moyai-harness:codex,moyai-session:s1,env:dev")
})

it("tags automation and bot sessions so tag rollups can report their spend", () => {
  assert.equal(gatewayIdentityHeaders(config, "codex", "s1", { automationId: "auto-1" })["x-litellm-tags"],
    "moyai,moyai-harness:codex,moyai-session:s1,moyai-automation:auto-1,env:dev")
  assert.equal(gatewayIdentityHeaders(config, "codex", "s1", { automationId: "auto-1", botId: "bot-1" })["x-litellm-tags"],
    "moyai,moyai-harness:codex,moyai-session:s1,moyai-automation:auto-1,moyai-bot:bot-1,env:dev")
})

it("sends no tags when request tagging is off", () => {
  assert.deepEqual(gatewayIdentityHeaders({ ...config, gatewayRequestTagsEnabled: false }, "codex", "s1", { automationId: "auto-1" }), {})
})
