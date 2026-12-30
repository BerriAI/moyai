import assert from "node:assert/strict"
import { test } from "node:test"
import { composerCommand } from "../src/composerCommands"

test("composer commands parse with either the ! or / prefix", () => {
  assert.deepEqual(composerCommand("!model"), { action: "model", modelId: undefined })
  assert.deepEqual(composerCommand("/model"), { action: "model", modelId: undefined })
  assert.deepEqual(composerCommand("!model gpt-6"), { action: "model", modelId: "gpt-6" })
  assert.deepEqual(composerCommand("/model anthropic/claude-fable-5"), { action: "model", modelId: "anthropic/claude-fable-5" })
  assert.deepEqual(composerCommand("  !MODEL gpt-6  "), { action: "model", modelId: "gpt-6" })
  assert.deepEqual(composerCommand("!agent"), { action: "agent", harnessId: undefined, modelId: undefined })
  assert.deepEqual(composerCommand("/agent codex"), { action: "agent", harnessId: "codex", modelId: undefined })
  assert.deepEqual(composerCommand("!harness codex test/model-y"), { action: "agent", harnessId: "codex", modelId: "test/model-y" })
  assert.deepEqual(composerCommand("!help"), { action: "help" })
  assert.deepEqual(composerCommand("/commands"), { action: "help" })
})

test("Slack-only commands get pointed at Slack instead of starting a turn", () => {
  assert.deepEqual(composerCommand("!profile save fast"), { action: "slack-only", keyword: "profile" })
  assert.deepEqual(composerCommand("/profiles"), { action: "slack-only", keyword: "profiles" })
  assert.deepEqual(composerCommand("!allow @sam"), { action: "slack-only", keyword: "allow" })
  assert.deepEqual(composerCommand("/revoke @sam"), { action: "slack-only", keyword: "revoke" })
})

test("a malformed known command shows usage instead of starting a turn", () => {
  assert.deepEqual(composerCommand("!model one two"), { action: "help" })
  assert.deepEqual(composerCommand("/agent a b c"), { action: "help" })
})

test("prompts and skill invocations never become composer commands", () => {
  assert.equal(composerCommand("model trains are fun"), undefined)
  assert.equal(composerCommand("review the diff"), undefined)
  assert.equal(composerCommand("/review the diff"), undefined)
  assert.equal(composerCommand("!deploy the fix"), undefined)
  assert.equal(composerCommand("!"), undefined)
  assert.equal(composerCommand("/"), undefined)
  // A skill named like a command picked from the hub is an invocation, not the command.
  const skill = { name: "model", id: "s1", version: null, updatedAt: null }
  assert.equal(composerCommand("/model the airflow", [{ kind: "skill", start: 0, skill }]), undefined)
  assert.equal(composerCommand("  /model the airflow", [{ kind: "skill", start: 2, skill }]), undefined)
  assert.deepEqual(composerCommand("/model x", [{ kind: "connector", start: 0, name: "model" }]),
    { action: "model", modelId: "x" })
})

test("agent display names can include spaces with or without a model", () => {
  const agents = [{ id: "claude", slug: "claude", name: "Claude Code" }]
  assert.deepEqual(composerCommand("!agent Claude Code", [], agents), { action: "agent", harnessId: "claude" })
  assert.deepEqual(composerCommand("/harness claude code test/model", [], agents),
    { action: "agent", harnessId: "claude", modelId: "test/model" })
})

test("pin commands take either prefix, and a sentence after them stays a prompt", () => {
  assert.deepEqual(composerCommand("!pin"), { action: "pin", pinned: true })
  assert.deepEqual(composerCommand("/pin"), { action: "pin", pinned: true })
  assert.deepEqual(composerCommand("!unpin"), { action: "pin", pinned: false })
  assert.deepEqual(composerCommand("/unpin "), { action: "pin", pinned: false })
  assert.equal(composerCommand("/pin the lodash version"), undefined)
})
