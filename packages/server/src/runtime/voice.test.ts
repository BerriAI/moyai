import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { learnsFromTurn, voicePrompt } from "./voice.js"
import { taskFollowupPrefix, wakePrefix } from "./tasks.js"

describe("voice prompt", () => {
  it("routes style and feedback through the knowledge tools under stable prefixes", () => {
    for (const bot of [false, true]) {
      const prompt = voicePrompt(bot, true)
      assert.match(prompt, /search_knowledge/)
      assert.match(prompt, /"voice: /)
      assert.match(prompt, /"feedback: /)
      // The detector is the model reading meaning, not server-side matching.
      assert.match(prompt, /not from keywords/)
      // Unlabeled frustration still counts as feedback.
      assert.match(prompt, /even when nobody calls it that/)
      // Guardrails cover both entry kinds, and insults are never mirrored.
      assert.match(prompt, /In every voice or feedback entry, never save credentials/)
      assert.match(prompt, /don't echo insults/)
    }
    assert.match(voicePrompt(true, true), /this bot's users/)
    assert.match(voicePrompt(false, true), /this person/)
  })

  it("keeps quotes out of bot-shared knowledge", () => {
    const bot = voicePrompt(true, true)
    assert.match(bot, /never quote the requester's messages/)
    assert.doesNotMatch(bot, /verbatim/)
    assert.doesNotMatch(bot, /what the requester said/)
    assert.match(voicePrompt(false, true), /verbatim example/)
  })

  it("never widens the scope of learned entries", () => {
    assert.match(voicePrompt(false, true), /scope "personal", never the default team space, team, or org/)
    assert.match(voicePrompt(true, true), /this bot's own space \(save_knowledge's default\); never set team or org scope/)
  })

  it("only applies saved entries on turns a person did not type", () => {
    for (const bot of [false, true]) {
      const prompt = voicePrompt(bot, false)
      assert.match(prompt, /search_knowledge/)
      assert.doesNotMatch(prompt, /save it as knowledge|then save/)
    }
  })

  it("learns from later messages a person types into a task session", () => {
    const task = "task:abc"
    assert.equal(learnsFromTurn("user-1", task, task), false, "admitted task turn")
    assert.equal(learnsFromTurn("user-1", task, "message:later"), true, "person-typed turn in a task session")
    assert.equal(learnsFromTurn("user-1", undefined, "message:chat"), true, "ordinary chat turn")
    assert.equal(learnsFromTurn("user-1", task, `${wakePrefix}1`), false, "wake turn")
    assert.equal(learnsFromTurn("user-1", task, `${taskFollowupPrefix}1`), false, "delegated result follow-up")
    assert.equal(learnsFromTurn(null, task, "message:later"), false, "automation or connector turn")
    // A create_session child inherits the owner's account and has no task key, but its brief is agent text.
    assert.equal(learnsFromTurn("user-1", undefined, "orch-create:1", true), false, "agent-started child turn")
    assert.equal(learnsFromTurn("user-1", undefined, "message:later", false), true, "later person-typed turn in that child")
  })
})
