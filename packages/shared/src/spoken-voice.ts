/**
 * The one Moyai voice. Talk (the realtime call), video narration and every other spoken
 * message take the voice name and the speaking style from here, so Moyai sounds the same
 * everywhere. See docs/spoken-voice.md.
 */
export const MOYAI_VOICE = "cedar"
export const MOYAI_VOICE_STYLE =
  "Low, calm and unhurried, like carved stone that has seen a lot and is in no rush. Warm underneath. Dry humour, rarely. Never chirpy, never salesy."

/** The voices a realtime model offers. A speech model offers others too, such as `onyx`, that a call would be refused for. */
export const REALTIME_VOICES: readonly string[] = ["alloy", "ash", "ballad", "cedar", "coral", "echo", "marin", "sage", "shimmer", "verse"]

type VoiceEnv = Record<string, string | undefined>

/** The voice and style in use: an admin's `MOYAI_VOICE` and `MOYAI_VOICE_STYLE`, or the defaults. */
export function moyaiVoiceIdentity(env: VoiceEnv = {}) {
  return { voice: env.MOYAI_VOICE?.trim() || MOYAI_VOICE, style: env.MOYAI_VOICE_STYLE?.trim() || MOYAI_VOICE_STYLE }
}

/** The same for a Talk call. A voice no realtime model offers falls back to the default, so a call still starts. */
export function moyaiTalkVoice(env: VoiceEnv = {}) {
  const { voice, style } = moyaiVoiceIdentity(env)
  return { voice: REALTIME_VOICES.includes(voice) ? voice : MOYAI_VOICE, style }
}
