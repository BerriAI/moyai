import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { voicePrompt } from "./voice.js"

describe("voice prompt", () => {
  it("routes style and feedback through the knowledge tools under stable prefixes", () => {
    for (const bot of [false, true]) {
      const prompt = voicePrompt(bot)
      assert.match(prompt, /search_knowledge/)
      assert.match(prompt, /"voice: /)
      assert.match(prompt, /"feedback: /)
      // The detector is the model reading meaning, not server-side matching.
      assert.match(prompt, /not from keywords/)
      // Unlabeled frustration still counts as feedback.
      assert.match(prompt, /even when nobody calls it that/)
      // Guardrails: no sensitive content saved, no mirrored insults.
      assert.match(prompt, /never save credentials/)
      assert.match(prompt, /don't echo insults/)
    }
    assert.match(voicePrompt(true), /this bot's users/)
    assert.match(voicePrompt(false), /this person/)
  })
})
