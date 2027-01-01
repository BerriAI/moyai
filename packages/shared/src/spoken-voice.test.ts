import assert from "node:assert/strict"
import { it } from "node:test"
import { MOYAI_VOICE, MOYAI_VOICE_STYLE, REALTIME_VOICES, moyaiTalkVoice, moyaiVoiceIdentity } from "./spoken-voice.js"

it("gives Talk and spoken messages one voice and one style", () => {
  assert.deepEqual(moyaiVoiceIdentity(), { voice: MOYAI_VOICE, style: MOYAI_VOICE_STYLE })
  assert.deepEqual(moyaiTalkVoice(), moyaiVoiceIdentity())
  // The default has to be a voice a call can use, or Talk and narration would differ out of the box.
  assert.ok(REALTIME_VOICES.includes(MOYAI_VOICE))
  const env = { MOYAI_VOICE: " sage ", MOYAI_VOICE_STYLE: " Cheerful. " }
  assert.deepEqual(moyaiVoiceIdentity(env), { voice: "sage", style: "Cheerful." })
  assert.deepEqual(moyaiTalkVoice(env), moyaiVoiceIdentity(env))
  assert.deepEqual(moyaiVoiceIdentity({ MOYAI_VOICE: " ", MOYAI_VOICE_STYLE: "" }), moyaiVoiceIdentity())
})

it("keeps a call on the default voice when the chosen one is for speech models only", () => {
  assert.deepEqual(moyaiTalkVoice({ MOYAI_VOICE: "onyx", MOYAI_VOICE_STYLE: "Cheerful." }), { voice: MOYAI_VOICE, style: "Cheerful." })
})
