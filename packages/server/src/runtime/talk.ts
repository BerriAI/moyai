import { TALK_SEND, TALK_STOP, moyaiTalkVoice } from "@moyai/shared"

/**
 * Talk is a voice on top of a session, not a second agent (see VISION.md).
 * A realtime speech model listens and speaks. It has no code, tools or
 * memory of its own: anything that needs the work goes to the session's
 * harness as an ordinary message, and the answer comes back to be spoken.
 * The voice and its style are the one Moyai voice, shared with narration (docs/spoken-voice.md).
 */
// Writes down what the person says, so the call can be read back afterwards. The voice model hears the audio itself.
const TRANSCRIBER = "gpt-4o-mini-transcribe"

const instructions = (style: string, title?: string) => `You are Moyai, speaking aloud with the person you work for. You are the voice of a coding agent ${title
  ? `working in the session "${title}"` : "that starts a new session with the first request you send it"}.

# Voice
${style}
Speak in short plain sentences, one or two at a time. No lists and no markdown. Never read out code, paths, links or IDs; name the thing instead, such as "the auth test" or "the pull request".

# How you work
You cannot see the code or run anything yourself. The agent in this session can.
- For anything that needs the work, such as a question about the code, a change, or the state of the task, call ${TALK_SEND} with the request in the person's own words, complete enough to stand alone. Say a few words first, such as "On it." Never guess the answer.
- The tool only confirms the request was sent. The agent's answer arrives later as a note, sometimes after minutes. Until then keep talking normally if they speak. Do not send the same request twice.
- When an answer arrives, say what matters in two sentences at most: the outcome first, then anything they must decide. Leave out how it was done. The full answer is on their screen, so give detail only when asked.
- If they say stop, cancel or never mind while work is running, call ${TALK_STOP}.
- Greetings, small talk and questions about yourself you answer yourself.
If you did not catch something, ask. Speak the language the person speaks.`

/** The realtime session the gateway is asked for. Set here so the browser cannot change the voice, prompt or tools. */
export function talkSession(model: string, title?: string, voiceEnv: Record<string, string | undefined> = {}) {
  const { voice, style } = moyaiTalkVoice(voiceEnv)
  return {
    type: "realtime",
    model,
    instructions: instructions(style, title === undefined ? undefined : title.replace(/[\s"\x00-\x1f]+/g, " ").trim().slice(0, 120) || "Untitled"),
    audio: {
      input: { turn_detection: { type: "semantic_vad" }, noise_reduction: { type: "near_field" }, transcription: { model: TRANSCRIBER } },
      output: { voice },
    },
    tool_choice: "auto",
    tools: [{
      type: "function", name: TALK_SEND,
      description: "Send a request to the coding agent in this session. The result only confirms it was sent. The answer arrives later as a note.",
      parameters: {
        type: "object", additionalProperties: false, required: ["message"],
        properties: { message: { type: "string", description: "The request, in the person's own words." } },
      },
    }, {
      type: "function", name: TALK_STOP,
      description: "Stop the work the coding agent is doing right now.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    }],
  }
}
