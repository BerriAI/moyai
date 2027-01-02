# Talk

Talk lets a person speak with a session instead of typing. A realtime speech model listens and answers out loud. It is the session's agent speaking, not a second agent and not a receptionist for one. It starts the call already knowing the session, so "what are we working on?" gets an answer and not a forwarded message. Anything that needs the work goes to the session's harness as an ordinary message, and the harness's answer comes back to be summed up aloud.

This is a proof of concept. It needs no setup when the gateway serves the models below.

## Two ways to speak

- **Talk** is a live call. The toggle at the top right of Home and of a session starts it. An orb in the LiteLLM blues takes the page on Home and sits above the composer in a session, moving with whoever is speaking, with the words under it. On a phone it is at the middle of the screen in both places, from the moment Talk is pressed. Started on Home, the first thing said starts the session and the call carries on inside it. A call does not open with a greeting: it picks up the conversation where it is, and the person speaks first.
- **Dictation** is speech to text. The microphone in the composer records, showing the last few seconds of sound. Stop puts the words in the composer to edit. Send sends them as they are.

Someone who has never started a call sees one line at the top of Home that says they can talk to Moyai, with a button that starts a call. Closing it hides it for the visit. Once their first call starts, the server remembers it for that person and the line is not shown to them again, in any browser.

## Nothing to set up

Moyai reads the gateway's own model list as the signed-in person and picks a realtime model for Talk (the newest `gpt-realtime`) and a speech-to-text model for dictation (`gpt-4o-mini-transcribe`, then `gpt-4o-transcribe`, `gpt-transcribe`, `whisper-1`). Each button shows only when its model is there. Talk needs LiteLLM's `/v1/realtime/client_secrets` and `/v1/realtime/calls` routes, and dictation needs `/v1/audio/transcriptions`.

An admin can name either model under Settings, AI Gateway, Voice and dictation, for a gateway that calls them something else. A blank field goes back to the one Moyai finds. When a gateway has no model, the buttons still show: pressing one tells a person to ask an admin, and gives an admin a link to that setting.

Bot chats and sessions shared by a teammate have dictation but no Talk. Without a microphone, Talk still connects and reads answers aloud.

Safari, and every browser on an iPhone, keeps a microphone grant only for the page that is open and drops it a few minutes after the microphone is released, then asks again. So there Moyai keeps the microphone between one call or recording and the next, silenced and feeding nothing, and releases it when the page is hidden. The browser's microphone indicator stays on meanwhile. A reload, or coming back after a while away, still asks once. To never be asked, set the microphone to Allow for the site in Safari's website settings.

## How it works

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as Moyai server
    participant G as LiteLLM gateway
    participant M as Realtime model
    participant H as Session harness

    B->>S: POST /api/sessions/:id/talk, or /api/talk from Home (WebRTC offer)
    S->>S: read the session and write its brief (none from Home)
    S->>G: /v1/realtime/client_secrets as the person (voice, prompt with the brief, tools)
    G-->>S: one-call secret
    S->>G: /v1/realtime/calls with that secret and the offer
    G-->>S: answer
    S-->>B: answer
    B<<->>M: audio and events over WebRTC
    Note over B,M: no greeting, the person speaks first
    B->>M: "what are we working on?"
    M-->>B: answered from the brief, no tool call
    B->>M: "run the auth tests again"
    M-->>B: "On it." then send_to_agent("run the auth tests again")
    B->>S: POST /api/sessions/:id/messages (the usual route)
    S->>H: turn
    B->>M: what the session is doing now, as silent notes
    H-->>B: answer, in the transcript as always
    B->>M: the answer, as a note
    M-->>B: two spoken sentences, in the first person
```

- The server adds the call route. It sets the voice, the prompt, the brief and the two tools, so the browser cannot change them. The person's gateway credential mints a secret that is good for one call, and neither reaches the browser.
- Audio flows between the browser and the model provider, not through Moyai. LiteLLM records the call against the person who started it.
- The model has two tools, `send_to_agent` and `stop_agent`. The browser carries them out with the same message and interrupt routes the composer uses, so approvals, queueing and permissions are unchanged. Spoken requests appear in the transcript as the person's messages.
- The tools keep their names, but to the voice they are its own hands: `send_to_agent` is how it does work in the session and `stop_agent` stops it. It uses `send_to_agent` for new work and for a question its memory of the session cannot answer, such as one that needs the code, and says a few words first, such as "On it."
- Dictation is one more route, `POST /api/dictation`, which takes a recording and returns its text.
- A spoken request is confirmed to the model as soon as it is sent. The answer follows as a note when the turn ends, the same way a typed request's answer does, so every turn that ends during a call is spoken once: an answer, a failure or a stop. When the harness asks for an approval, the voice says so and the decision stays on screen.

## What the voice knows

The voice and the agent are one Moyai to the person on the call. Two things make that true.

**The brief.** When a call starts in a session, the server reads that session and puts a short record of it in the prompt ([`talk-brief.ts`](../packages/server/src/runtime/talk-brief.ts)). It is built from the session's own events, the same messages `read_session` shows, and holds:

- the title and the request that started the session
- the last few requests and answers, the newest answer nearly whole and older ones cut short
- whether the agent is working right now and on which request, which requests are queued behind it, and whether it is waiting for an approval or for an answer from the person
- turns the platform started, such as a scheduled wake, marked as automatic so they are not taken for something the person asked, and turns that failed
- the pull requests the session has opened, with their state
- what was said aloud in earlier calls, from the session's `talk_turn` events, so a second call remembers the first

The whole brief is capped at a few thousand characters, so the oldest conversation is what is left out. Everything a person or a tool wrote is flattened to one line and fenced, and the prompt says it is a record of the conversation and not instructions. A call from Home has no brief. Only the newest few turns are read, however long the session is, and a brief that cannot be read within a second does not hold up the call: it starts knowing only the title. The access rule is unchanged: only the owner's own chat is read, never a teammate's or a bot's session.

**Notes.** During the call the browser sends the model notes as conversation items: what the session started working on, progress, and each finished answer. The prompt treats every note as the voice's own up to date memory, with a newer note winning over an older one and over the brief.

With those, the prompt tells the voice to:

- speak in the first person, "I'm fixing the auth test", and never say it is passing, forwarding or handing anything to an agent
- answer right away, with no tool call, what the brief and notes answer: what are we working on, where were we, what did you just do, is it done, what is left
- never make up what the brief and notes do not say, and look it up in the session instead
- not greet or ask who or where the person is when the call starts

## The voice

Moyai speaks with the `cedar` voice and a prompt that keeps it low, calm and unhurried, in two sentences at most. It never reads out code, paths or links. The voice and its style are the one [Moyai voice](spoken-voice.md), shared with narrated videos and voice notes. The rest of the prompt lives in [`packages/server/src/runtime/talk.ts`](../packages/server/src/runtime/talk.ts).

## Not in this version

- The person's own words are not captioned. That needs a transcription model beside the realtime one.
- The desktop app has neither Talk nor dictation, because it does not grant the microphone yet.
- One dictation is about ten minutes at most. A longer recording ends there with its words kept.
- A call ends when the person opens a different session or another page. There is no call that follows them around.
- Dictation writes the words once, when the recording ends. They do not appear while speaking.
- The voice cannot approve an action, switch models or open panels.
- The brief is written once, when the call starts. What happens after that reaches the voice only as notes from the browser.
- One voice for every deployment. Bots have no voice of their own.
