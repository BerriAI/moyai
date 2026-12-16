import assert from "node:assert/strict"
import { test } from "node:test"
import { parseSlackCommand } from "./commands.js"

const bot = "U1"

test("thread mentions parse into session commands", () => {
  assert.deepEqual(parseSlackCommand("<@U1> allow <@U3>", bot), { action: "allow", target: "U3" })
  assert.deepEqual(parseSlackCommand("<@U1> /revoke <@U3>", bot), { action: "revoke", target: "U3" })
  assert.deepEqual(parseSlackCommand("<@U1> REVOKE <@U3>", bot), { action: "revoke", target: "U3" })
  assert.deepEqual(parseSlackCommand("<@U1> /help", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> /model", bot), { action: "model", modelId: undefined })
  assert.deepEqual(
    parseSlackCommand("<@U1> /model anthropic/claude-fable-5", bot),
    { action: "model", modelId: "anthropic/claude-fable-5" },
  )
  assert.deepEqual(parseSlackCommand("<@U1> /model `gpt-6`", bot), { action: "model", modelId: "gpt-6" })
  assert.deepEqual(parseSlackCommand("<@U1> /agent", bot), { action: "agent", harnessId: undefined, modelId: undefined })
  assert.deepEqual(parseSlackCommand("<@U1> /harness codex", bot), { action: "agent", harnessId: "codex", modelId: undefined })
  assert.deepEqual(
    parseSlackCommand("<@U1>  /agent claude-code anthropic/claude-opus-5-5", bot),
    { action: "agent", harnessId: "claude-code", modelId: "anthropic/claude-opus-5-5" },
  )
})

test("a malformed known command asks for usage instead of starting a turn", () => {
  assert.deepEqual(parseSlackCommand("<@U1> /model one two", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> /agent a b c", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> /model <https://x|x>", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> /allow <@U3> please", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> /help me", bot), { action: "help" })
})

test("switch and profile mentions parse into session commands", () => {
  assert.deepEqual(
    parseSlackCommand("<@U1> /switch codex openai/gpt-5", bot),
    { action: "agent", harnessId: "codex", modelId: "openai/gpt-5" },
  )
  assert.deepEqual(parseSlackCommand("<@U1> /switch", bot), { action: "picker" })
  assert.deepEqual(parseSlackCommand("<@U1> /switch codex", bot), { action: "agent", harnessId: "codex", modelId: undefined })
  assert.deepEqual(parseSlackCommand("<@U1> /switch a b c", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> /profile", bot), { action: "profile", op: "list" })
  assert.deepEqual(parseSlackCommand("<@U1> /profiles", bot), { action: "profile", op: "list" })
  assert.deepEqual(parseSlackCommand("<@U1> /profile Fast", bot), { action: "profile", op: "apply", name: "fast" })
  assert.deepEqual(parseSlackCommand("<@U1> /profile save fast", bot), { action: "profile", op: "save", name: "fast" })
  assert.deepEqual(parseSlackCommand("<@U1> /profile `SAVE` `fast`", bot), { action: "profile", op: "save", name: "fast" })
  assert.deepEqual(parseSlackCommand("<@U1> /profile rm fast", bot), { action: "profile", op: "delete", name: "fast" })
  assert.deepEqual(parseSlackCommand("<@U1> /profile save", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> /profile save a b", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> /profile -bad", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> /profile save such-a-very-long-profile-name", bot), { action: "help" })
})

test("prompts, other bots and unknown slash text never become commands", () => {
  assert.equal(parseSlackCommand("<@U1> allow <@U3> please", bot), undefined)
  assert.equal(parseSlackCommand("<@U1> allow everyone", bot), undefined)
  assert.equal(parseSlackCommand("<@U1> model trains are fun", bot), undefined)
  assert.equal(parseSlackCommand("<@U1> switch to codex", bot), undefined)
  assert.equal(parseSlackCommand("<@U1> profile me", bot), undefined)
  assert.equal(parseSlackCommand("<@U1> /loop check the deploy", bot), undefined)
  assert.equal(parseSlackCommand("<@U1> run the tests", bot), undefined)
  assert.equal(parseSlackCommand("<@U2> /model x", bot), undefined)
  assert.equal(parseSlackCommand("/model x", bot), undefined)
})
