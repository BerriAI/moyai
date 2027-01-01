# The Moyai voice

Moyai speaks in one voice. A [Talk](talk.md) call uses it, demo videos Moyai records carry spoken narration in it, and it says anything else Moyai delivers as audio, such as a voice note or a spoken update.

This page is about how Moyai sounds. For how it learns a team's writing style, see [Team voice and implicit feedback](voice.md).

## The default voice

| Setting | Default | Why |
| --- | --- | --- |
| Speech model | `openai/gpt-4o-mini-tts` | It takes a speaking style in plain words, so the voice can match how Moyai writes. It is fast and cheap enough to call once per line. |
| Voice | `cedar` | A low, even voice that sounds like a coworker talking, not an announcer. It is the voice Talk has always used, and both `openai/gpt-4o-mini-tts` and the realtime models offer it. |
| Speaking style | "Low, calm and unhurried, like carved stone that has seen a lot and is in no rush. Warm underneath. Dry humour, rarely. Never chirpy, never salesy." | Moyai writes in short, plain sentences. It should sound the same way. |

The voice name and the style are defined once, in `packages/shared/src/spoken-voice.ts`. Talk (`packages/server/src/runtime/talk.ts`) and spoken messages (`moyaiVoice()` in `packages/runner/src/voice.ts`) both read them from there, so a call and a narrated video cannot drift apart. The agent never picks a voice either: it supplies words, and the platform decides how they sound.

### Change it

Set these on the Moyai server. It hands them to every sandbox it creates, so new sandboxes use the new voice and running ones keep theirs until they are released.

| Environment variable | Helm value | Sets |
| --- | --- | --- |
| `MOYAI_VOICE_MODEL` | `voice.model` | The gateway speech model for narration and voice notes, such as `openai/tts-1-hd`. Talk uses the realtime model chosen in [Settings](talk.md). |
| `MOYAI_VOICE` | `voice.name` | The voice name, such as `sage`. It sets Talk as well as narration and voice notes. |
| `MOYAI_VOICE_STYLE` | `voice.style` | The speaking style, in a sentence. It sets Talk as well. Speech models that take no style ignore it. |

Pick a voice both kinds of model offer, so a call and a video sound the same: `alloy`, `ash`, `ballad`, `cedar`, `coral`, `echo`, `marin`, `sage`, `shimmer` or `verse`. The realtime models refuse `fable`, `onyx` and `nova`, so with one of those narration uses it and Talk stays on `cedar`. `openai/tts-1` and `openai/tts-1-hd` do not offer `cedar`, `marin`, `ballad` or `verse`, so set a voice along with either of those models. Talk reads the voice when a call starts, so a server restart is enough for it.

The model must be one the signed-in user can call on the LiteLLM gateway. Any model that serves `/v1/audio/speech` works.

### What the gateway must allow

Speech uses the same access as [calling other models from scripts](using-moyai.md#calling-other-models-from-scripts), so the same two conditions apply. If either is missing, videos are silent and the agent says so.

- The session needs delegated LiteLLM access. A shared service account or a password login has none.
- When people sign in through your own identity provider, Moyai calls `/audio/speech` with a one-hour LiteLLM key limited to inference. Those users must be allowed to create keys. LiteLLM denies this to team members by default, so grant the team the `/key/generate` member permission.

## How speech is made

Speech is one more model call on the signed-in user's gateway access. It is the same access scripts in the sandbox already have, so there is no new credential, server route or setting. The runner posts the words and the voice to `/v1/audio/speech` through Moyai's gateway relay and gets MP3 audio back. Usage is attributed to the user like any other model call.

Two tools use it. Both take only text.

| Tool | Use | Result |
| --- | --- | --- |
| `capture` action `narrate` (Computer) | Narrate a screen recording. | The line is on the finished video's audio track. |
| `speak` (voice) | Any other spoken message. | An MP3 in the workspace, which the agent shares with `send_file` or `attach_file`. |

`speak` is available on every turn that has gateway script access. Narration needs Computer as well.

## Narrating a recording

The agent supplies the words. The platform turns them into speech and puts them on the video.

1. The agent calls `capture` with `start_recording`.
2. Before each step, it calls `capture` with `narrate` and one or two short sentences.
3. It does the step, then narrates the next one.
4. It calls `stop_recording`. The result says whether the video has narration.

**Timing is when the agent speaks.** A line starts at the point in the video where `narrate` was called. If the previous line is still being said, it starts right after that one, so lines never overlap. The result tells the agent when the line starts and how long it takes to say. `stop_recording` waits for the last line to finish, so a video never ends mid-sentence. **Stop task** ends that wait at once. Time spent in a handoff is not recorded and does not count.

The desktop is not held while the gateway makes the speech, so a person can still take control during a slow speech call, and a line spoken during a takeover is kept. Lines stay in the order they were called in. `stop_recording` also waits up to 25 seconds for a line the gateway has not returned yet. A line that fails takes no time on the track.

When the recording stops, the runner copies the video unchanged and adds one AAC audio track with every line at its start time. Only the narrated video is published to **Computer**.

**The agent never touches the capture file.** Saved captures and the narration audio live in the desktop's private directory, which belongs to the runner's operating system account. In the Moyai image the agent runs under a different account and cannot read it, so it could not mix audio in with its own tools. That boundary stays as it is. The runner owns the file, so the runner does the mix, and the agent shares the result with `send_file` as before.

## When there is no speech model

The video is still recorded and delivered. The agent is told plainly, at every step, that it is silent:

- `narrate` fails with `computer.narration_unavailable`. The message says why (the turn has no gateway speech access, or the gateway refused the model) and tells the agent to keep recording.
- `stop_recording` returns the video and says: "This video has no narration or audio. Tell the user the video has no narration, and never say it has narration or audio."
- If some lines were spoken and others failed, the video carries the lines that worked, and each failed line was reported when it happened.
- If the mix itself fails, the silent video is published and reported as silent.

A video is reported as narrated only when the narrated file was written. `speak` fails the same way, with `voice.unavailable`, and tells the agent to send text instead.

## Not covered

- Recordings a person starts with **Record** in the Computer panel are silent. The agent can narrate only a recording it started.
- Local Moyai on macOS does not record video, so it does not narrate.
- The web chat shows images and videos inline, not audio. A `speak` file plays inline in Slack and is a downloadable attachment in the web chat.
- Under agent isolation the agent still cannot copy a saved capture into the workspace with shell tools. `send_file` and the Computer panel are the ways to get one out.
