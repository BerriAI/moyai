import assert from "node:assert/strict"
import { it } from "node:test"
import { MOYAI_VOICE, MOYAI_VOICE_STYLE, moyaiVoiceIdentity } from "@moyai/shared"
import { talkSession } from "./talk.js"

const spoken = (env?: Record<string, string>) => {
  const session = talkSession("openai/gpt-realtime", "Fix the auth test", env)
  return { voice: session.audio.output.voice, instructions: session.instructions }
}

it("speaks a call in the one Moyai voice that narration uses", () => {
  const { voice, instructions } = spoken()
  assert.equal(voice, MOYAI_VOICE)
  assert.match(instructions, /# Voice\n(.+)\n/)
  assert.equal(/# Voice\n(.+)\n/.exec(instructions)?.[1], MOYAI_VOICE_STYLE)
})

it("follows the deployment's voice and style, as narration does", () => {
  const env = { MOYAI_VOICE: "sage", MOYAI_VOICE_STYLE: "Cheerful." }
  const { voice, instructions } = spoken(env)
  assert.equal(voice, moyaiVoiceIdentity(env).voice)
  assert.ok(instructions.includes(`# Voice\n${moyaiVoiceIdentity(env).style}\n`))
  assert.ok(!instructions.includes(MOYAI_VOICE_STYLE))
  // A voice only speech models offer would have the gateway refuse the call.
  assert.equal(spoken({ MOYAI_VOICE: "onyx" }).voice, MOYAI_VOICE)
})
