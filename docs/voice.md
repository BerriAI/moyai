# Team voice and implicit feedback

Moyai gradually talks more like the engineers it works with, and remembers
feedback they never labeled as feedback. There is no server-side pipeline or
classifier: the mechanism is a standing prompt (`packages/server/src/runtime/voice.ts`)
injected into every turn that has knowledge tools, so the harness itself does
the sampling, the detecting, and the recall.

## How it works

- **Sampling.** While working, the agent notices how the requester writes
  (brevity, abbreviations, casing, slang, emoji). In personal sessions it saves
  a few short verbatim messages as `voice: <example> — <trait>`. Bot saves are
  shared with every bot user, so bot sessions save only the trait in general
  terms and never quote the requester. It updates existing entries instead of
  accumulating near-duplicates, and no voice or feedback entry may hold
  credentials, code, sensitive personal content, or private project details.
- **Who it learns from.** Learning happens only on turns a person typed.
  Wake, follow-up, automation, and connector turns, the opening turn of a
  delegated task, and turns another agent started (such as a `create_session`
  child's brief) carry text the requester didn't write, so they only apply
  saved entries. Later messages a person sends to a task session still learn.
- **Implicit feedback.** Corrections, complaints, frustration, and cursing
  about the agent's output count as feedback even when nobody says "feedback".
  The agent judges this from the meaning of the message — the detector is a
  prompt, not keyword matching — fixes the work, then saves
  `feedback: <what to do differently> — why: <what was expected>` (in bot
  sessions, the why describes the kind of correction in general terms).
- **Injection.** At the start of every later session, the agent searches
  knowledge for `voice:` and `feedback:` entries and applies them: replies in
  the team's register, guidance followed without a reminder.
- **Storage.** Snippets are ordinary LiteLLM knowledge entries. Personal
  sessions save them with scope `personal` explicitly, since the save default
  is the person's team space; bot sessions save to the bot's own space. The
  prompt never lets them go to team or org scope, so an entry is never visible more widely
  than the conversation it came from. They use the existing `/api/knowledge`
  management UI. Nothing new to deploy.

Mirroring covers tone and brevity only: the agent stays accurate and
respectful, does not echo insults back, and keeps code, commits, and PRs in
standard professional form.

```mermaid
sequenceDiagram
    participant Eng as Engineer (Slack / web)
    participant Server as Moyai server
    participant Agent as Harness (agent)
    participant KB as LiteLLM knowledge

    Note over Server: every turn with knowledge tools
    Server->>Agent: turn prompt + voicePrompt()
    Agent->>KB: search_knowledge "voice:" / "feedback:"
    KB-->>Agent: saved style examples + guidance
    Note over Agent: replies in the team's register,<br/>applies remembered feedback

    Eng->>Agent: "ur shit is chopped, that's wrong"
    Note over Agent: prompt-based detector reads meaning:<br/>frustration = feedback, unlabeled
    Agent->>Agent: fix the work first
    Agent->>KB: save_knowledge "feedback: ... — why: ..."

    Eng->>Agent: distinctive message style
    Agent->>KB: save_knowledge "voice: <verbatim> — <trait>"

    Note over Server,KB: next session starts with those snippets applied
```
