# Talk

Talk lets a person speak with a session instead of typing. A realtime speech model listens and answers out loud. It is a voice for the session, not a second agent: anything that needs the work goes to the session's harness as an ordinary message, and the harness's answer comes back to be summed up aloud.

This is a proof of concept. It needs no setup when the gateway serves the models below.

## Two ways to speak

- **Talk** is a live call. The toggle at the top right of Home and of a session starts it. An orb in the LiteLLM blues takes the page on Home and sits above the composer in a session, moving with whoever is speaking, with the words under it. On a phone it is at the middle of the screen in both places, from the moment Talk is pressed. Started on Home, the first thing said starts the session and the call carries on inside it.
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
    S->>G: /v1/realtime/client_secrets as the person (voice, prompt, tools)
    G-->>S: one-call secret
    S->>G: /v1/realtime/calls with that secret and the offer
    G-->>S: answer
    S-->>B: answer
    B<<->>M: audio and events over WebRTC
    M-->>B: send_to_agent("run the auth tests")
    B->>S: POST /api/sessions/:id/messages (the usual route)
    S->>H: turn
    H-->>B: answer, in the transcript as always
    B->>M: the answer, as a note
    M-->>B: two spoken sentences
```

- The server adds the call route. It sets the voice, the prompt and the two tools, so the browser cannot change them. The person's gateway credential mints a secret that is good for one call, and neither reaches the browser.
- Audio flows between the browser and the model provider, not through Moyai. LiteLLM records the call against the person who started it.
- The model has two tools, `send_to_agent` and `stop_agent`. The browser carries them out with the same message and interrupt routes the composer uses, so approvals, queueing and permissions are unchanged. Spoken requests appear in the transcript as the person's messages.
- Dictation is one more route, `POST /api/dictation`, which takes a recording and returns its text.
- A spoken request is confirmed to the model as soon as it is sent. The answer follows as a note when the turn ends, the same way a typed request's answer does, so every turn that ends during a call is spoken once: an answer, a failure or a stop. When the harness asks for an approval, the voice says so and the decision stays on screen.

## The voice

Moyai speaks with the `cedar` voice and a prompt that keeps it low, calm and unhurried, in two sentences at most. It never reads out code, paths or links. The voice and its style are the one [Moyai voice](spoken-voice.md), shared with narrated videos and voice notes. The rest of the prompt lives in [`packages/server/src/runtime/talk.ts`](../packages/server/src/runtime/talk.ts).

## Not in this version

- The person's own words are not captioned. That needs a transcription model beside the realtime one.
- The desktop app has neither Talk nor dictation, because it does not grant the microphone yet.
- One dictation is about ten minutes at most. A longer recording ends there with its words kept.
- A call ends when the person opens a different session or another page. There is no call that follows them around.
- Dictation writes the words once, when the recording ends. They do not appear while speaking.
- The voice cannot approve an action, switch models or open panels.
- One voice for every deployment. Bots have no voice of their own.
