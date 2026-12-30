import assert from "node:assert/strict"
import { test } from "node:test"
import { SLACK_COMMAND_KEYWORDS } from "@moyai/shared"
import { parseSlackCommand, slackCommandHelp } from "./commands.js"

const bot = "U1"

test("command identifiers only lose surrounding code formatting", () => {
  assert.deepEqual(parseSlackCommand("!model ```one`two```", bot), { action: "model", modelId: "one`two" })
  assert.deepEqual(parseSlackCommand("!model ```", bot), { action: "help" })
})

test("goal controls parse as commands while a goal objective stays a prompt", () => {
  assert.deepEqual(parseSlackCommand("!goal", bot), { action: "goal", op: "status" })
  assert.deepEqual(parseSlackCommand("<@U1> !goal STATUS", bot), { action: "goal", op: "status" })
  assert.deepEqual(parseSlackCommand("!goal pause", bot), { action: "goal", op: "pause" })
  assert.deepEqual(parseSlackCommand("!goal resume", bot), { action: "goal", op: "resume" })
  assert.deepEqual(parseSlackCommand("<@U1> !goal cancel", bot), { action: "goal", op: "cancel" })
  // The objective form flows to the agent, which creates the goal with goal_create.
  assert.equal(parseSlackCommand("!goal get the build green until CI passes", bot), undefined)
  assert.equal(parseSlackCommand("<@U1> !goal pause the deploys", bot), undefined)
  assert.equal(parseSlackCommand("<@U1> goal status", bot), undefined)
  // A slash works the same way.
  assert.deepEqual(parseSlackCommand("<@U1> /goal", bot), { action: "goal", op: "status" })
  assert.deepEqual(parseSlackCommand("<@U1> /goal pause", bot), { action: "goal", op: "pause" })
  assert.equal(parseSlackCommand("<@U1> /goal keep the build green", bot), undefined)
})

test("thread mentions parse into session commands", () => {
  assert.deepEqual(parseSlackCommand("<@U1> allow <@U3>", bot), { action: "allow", target: "U3" })
  assert.deepEqual(parseSlackCommand("<@U1> !revoke <@U3>", bot), { action: "revoke", target: "U3" })
  assert.deepEqual(parseSlackCommand("<@U1> REVOKE <@U3>", bot), { action: "revoke", target: "U3" })
  assert.deepEqual(parseSlackCommand("<@U1> !help", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> !model", bot), { action: "model", modelId: undefined })
  assert.deepEqual(
    parseSlackCommand("<@U1> !model anthropic/claude-fable-5", bot),
    { action: "model", modelId: "anthropic/claude-fable-5" },
  )
  assert.deepEqual(parseSlackCommand("<@U1> !model `gpt-6`", bot), { action: "model", modelId: "gpt-6" })
  assert.deepEqual(parseSlackCommand("<@U1> !agent", bot), { action: "agent", harnessId: undefined, modelId: undefined })
  assert.deepEqual(parseSlackCommand("<@U1> !harness codex", bot), { action: "agent", harnessId: "codex", modelId: undefined })
  assert.deepEqual(
    parseSlackCommand("<@U1>  !agent claude-code anthropic/claude-opus-5-5", bot),
    { action: "agent", harnessId: "claude-code", modelId: "anthropic/claude-opus-5-5" },
  )
})

test("an explicit command can touch the bot mention", () => {
  assert.deepEqual(parseSlackCommand("<@U1>!harness", bot), { action: "agent", harnessId: undefined, modelId: undefined })
  assert.equal(parseSlackCommand("<@U3>!harness", bot), undefined)
  assert.equal(parseSlackCommand("<@U1>harness", bot), undefined)
})

test("Slack advertises !harness and still accepts !agent with the same arguments", () => {
  assert.match(slackCommandHelp, /`!harness <harness> \[model-id\]`/)
  assert.doesNotMatch(slackCommandHelp, /`!agent/)
  for (const command of ["!harness", "!agent"]) {
    assert.deepEqual(parseSlackCommand(`${command} codex test/model`, bot), {
      action: "agent", harnessId: "codex", modelId: "test/model",
    })
  }
})

test("!flag keeps the raw expectation text, minus one layer of quotes", () => {
  assert.deepEqual(
    parseSlackCommand("<@U1> !flag it should have opened a PR, not pushed to main", bot),
    { action: "feedback", expectations: "it should have opened a PR, not pushed to main" },
  )
  assert.deepEqual(
    parseSlackCommand('<@U1> !flag "it should have opened a PR"', bot),
    { action: "feedback", expectations: "it should have opened a PR" },
  )
  assert.deepEqual(
    parseSlackCommand("<@U1> !flag expected <https://x|the deploy> to pass", bot),
    { action: "feedback", expectations: "expected <https://x|the deploy> to pass" },
  )
  // Empty expectations become a usage reply downstream instead of a turn.
  assert.deepEqual(parseSlackCommand("<@U1> !flag", bot), { action: "feedback", expectations: "" })
  assert.deepEqual(parseSlackCommand("!flag keep the description short", bot), {
    action: "feedback", expectations: "keep the description short",
  })
  // !feedback stays as a hidden alias.
  assert.deepEqual(parseSlackCommand("<@U1> !feedback it should have opened a PR", bot), {
    action: "feedback", expectations: "it should have opened a PR",
  })
  // Without the prefix this is a prompt, matching the other keywords.
  assert.equal(parseSlackCommand("<@U1> flag the run looks wrong", bot), undefined)
})

test("only a bot mention followed by sleep pauses a thread", () => {
  assert.deepEqual(parseSlackCommand("<@U1> sleep", bot), { action: "sleep" })
  assert.deepEqual(parseSlackCommand("  <@U1>  Sleep  ", bot), { action: "sleep" })
  for (const text of ["sleep", "<@U2> sleep", "<@U1> sleep on it", "/sleep", "<@U1> /sleep", "/wake", "<@U1> /wake", "<@U1> wake"]) {
    assert.equal(parseSlackCommand(text, bot), undefined, text)
  }
})

test("a malformed known command asks for usage instead of starting a turn", () => {
  assert.deepEqual(parseSlackCommand("<@U1> !model one two", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> !agent a b c", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> !model <https://x|x>", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> !allow <@U3> please", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> !help me", bot), { action: "help" })
})

test("profile mentions parse into session commands", () => {
  assert.deepEqual(parseSlackCommand("<@U1> !profile", bot), { action: "profile", op: "list" })
  assert.deepEqual(parseSlackCommand("<@U1> !profiles", bot), { action: "profile", op: "list" })
  assert.deepEqual(parseSlackCommand("<@U1> !profile Fast", bot), { action: "profile", op: "apply", name: "fast" })
  assert.deepEqual(parseSlackCommand("<@U1> !profile save fast", bot), { action: "profile", op: "save", name: "fast" })
  assert.deepEqual(parseSlackCommand("<@U1> !profile save constructor", bot), { action: "profile", op: "save", name: "constructor" })
  assert.deepEqual(parseSlackCommand("<@U1> !profile constructor", bot), { action: "profile", op: "apply", name: "constructor" })
  assert.deepEqual(parseSlackCommand("<@U1> !profile `SAVE` `fast`", bot), { action: "profile", op: "save", name: "fast" })
  assert.deepEqual(parseSlackCommand("<@U1> !profile rm fast", bot), { action: "profile", op: "delete", name: "fast" })
  assert.deepEqual(parseSlackCommand("<@U1> !profile save", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> !profile save a b", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> !profile -bad", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> !profile save such-a-very-long-profile-name", bot), { action: "help" })
})

test("bare prefixed replies parse without tagging the bot", () => {
  assert.deepEqual(parseSlackCommand("!model", bot), { action: "model", modelId: undefined })
  assert.deepEqual(parseSlackCommand("!model gpt-6", bot), { action: "model", modelId: "gpt-6" })
  assert.deepEqual(parseSlackCommand("!agent codex", bot), { action: "agent", harnessId: "codex", modelId: undefined })
  assert.deepEqual(parseSlackCommand("!effort", bot), { action: "effort", effort: undefined })
  assert.deepEqual(parseSlackCommand("!effort HIGH", bot), { action: "effort", effort: "high" })
  assert.deepEqual(parseSlackCommand("<@U1> !effort xhigh", bot), { action: "effort", effort: "xhigh" })
  assert.deepEqual(parseSlackCommand("!effort one two", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("!profile save fast", bot), { action: "profile", op: "save", name: "fast" })
  assert.deepEqual(parseSlackCommand("!allow <@U3>", bot), { action: "allow", target: "U3" })
  assert.deepEqual(parseSlackCommand("!model one two", bot), { action: "help" })
})

test("every command accepts a slash, and other slash text is a prompt", () => {
  // Slack intercepts a bare /model, but a tagged one arrives.
  assert.deepEqual(parseSlackCommand("<@U1> /model", bot), { action: "model", modelId: undefined })
  assert.deepEqual(parseSlackCommand("<@U1>/model gpt-6", bot), { action: "model", modelId: "gpt-6" })
  assert.deepEqual(parseSlackCommand("/model gpt-6", bot), { action: "model", modelId: "gpt-6" })
  assert.deepEqual(parseSlackCommand("<@U1> /harness codex", bot), { action: "agent", harnessId: "codex", modelId: undefined })
  assert.deepEqual(parseSlackCommand("<@U1> /effort high", bot), { action: "effort", effort: "high" })
  assert.deepEqual(parseSlackCommand("<@U1> /profile save fast", bot), { action: "profile", op: "save", name: "fast" })
  assert.deepEqual(parseSlackCommand("<@U1> /help", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> /allow <@U3>", bot), { action: "allow", target: "U3" })
  assert.deepEqual(parseSlackCommand("<@U1> /revoke <@U3>", bot), { action: "revoke", target: "U3" })
  assert.deepEqual(parseSlackCommand("<@U1> /allow", bot), { action: "help" })
  assert.deepEqual(parseSlackCommand("<@U1> /flag it broke", bot), { action: "feedback", expectations: "it broke" })
  for (const keyword of SLACK_COMMAND_KEYWORDS) {
    const command = parseSlackCommand(`<@U1> !${keyword}`, bot)
    assert.ok(command, keyword)
    assert.deepEqual(parseSlackCommand(`<@U1> /${keyword}`, bot), command, keyword)
  }
  for (const text of ["<@U1> /review", "<@U1>/review", "<@U2> /model", "<@U2> /allow <@U3>"]) {
    assert.equal(parseSlackCommand(text, bot), undefined, text)
  }
  // Unknown or excited !text is still a prompt, not a command.
  assert.equal(parseSlackCommand("!deploy the fix", bot), undefined)
  assert.equal(parseSlackCommand("<@U1> !ship it", bot), undefined)
  assert.equal(parseSlackCommand("!sleep", bot), undefined)
})

test("prompts, other bots and unknown slash text never become commands", () => {
  assert.equal(parseSlackCommand("<@U1> allow <@U3> please", bot), undefined)
  assert.equal(parseSlackCommand("<@U1> allow everyone", bot), undefined)
  assert.equal(parseSlackCommand("<@U1> model trains are fun", bot), undefined)
  assert.equal(parseSlackCommand("<@U1> switch to codex", bot), undefined)
  assert.equal(parseSlackCommand("<@U1> /switch codex gpt-5", bot), undefined)
  assert.equal(parseSlackCommand("<@U1> profile me", bot), undefined)
  assert.equal(parseSlackCommand("<@U1> /loop check the deploy", bot), undefined)
  assert.equal(parseSlackCommand("<@U1> run the tests", bot), undefined)
  assert.equal(parseSlackCommand("<@U2> !model x", bot), undefined)
  // Without the mention, only the prefixed form is a command.
  assert.equal(parseSlackCommand("model gpt-6", bot), undefined)
  assert.equal(parseSlackCommand("allow <@U3>", bot), undefined)
  assert.equal(parseSlackCommand("/deploy the fix", bot), undefined)
})

test("pin commands take either prefix, and a sentence after them stays a prompt", () => {
  for (const [keyword, pinned] of [["pin", true], ["unpin", false]] as const) {
    assert.deepEqual(parseSlackCommand(`!${keyword}`, bot), { action: "pin", pinned })
    assert.deepEqual(parseSlackCommand(`/${keyword}`, bot), { action: "pin", pinned })
    assert.deepEqual(parseSlackCommand(`<@U1> /${keyword}`, bot), { action: "pin", pinned })
    assert.equal(parseSlackCommand(keyword, bot), undefined)
    assert.equal(parseSlackCommand(`<@U1> /${keyword} the lodash version`, bot), undefined)
  }
})

test("stop takes either prefix, and a sentence after it stays a prompt", () => {
  for (const text of ["!stop", "/stop", "<@U1> !stop", "<@U1> /stop", "<@U1> !STOP"]) {
    assert.deepEqual(parseSlackCommand(text, bot), { action: "stop" }, text)
  }
  for (const text of ["stop", "<@U1> stop", "<@U1> /stop the staging server", "<@U2> !stop"]) {
    assert.equal(parseSlackCommand(text, bot), undefined, text)
  }
  assert.match(slackCommandHelp, /`!stop`/)
})
