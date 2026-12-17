# Proposal: actionable errors for cross-channel Slack posts

**Status:** proposed
**Date:** 2026-12-17
**Area:** `packages/server/src/slack/access.ts`, `packages/server/src/slack/tools.ts`

## Problem

A session owner or teammate asks the agent to "cross post the learning on
#team-backend-eng". The post is blocked, and the agent tells the thread:

> Couldn't post it, Slack send access dropped mid-turn before the message went out.

Access did not drop. The post was rejected by destination authorization, but
several rejection paths throw the generic `denied()` error — *"Slack access is
no longer available for this turn."* — so the agent misdiagnoses a policy
decision as a mid-turn credential failure and reports nonsense to the user.

### Reproduced

1. From a shared-thread session, call `send_message` with a channel the owner
   never tagged → rejected (`requireDestination`, "channel tagged by the
   owner"). This path already has a clear message.
2. The screenshot case: a **teammate** (not the session owner) asks for the
   crosspost. `requireDestination` hits
   `if (author.data.senderId !== this.binding.senderId || this.participants.size) throw denied()`
   and the agent sees only *"Slack access is no longer available for this
   turn."* Same opaque `denied()` fires when the bot is not a member of the
   target channel (`memberRoom`) or the channel fails the `localRoom` check.

## Why the gate exists (keep all of this)

Cross-channel posting is deliberately owner-gated: only the latest
authenticated owner message can select a destination, teammates can steer work
but not authorize publishing, the bot and requesters must be members of the
target, and Slack Connect / shared channels are excluded. None of that should
change. This proposal only changes what the *agent is told* when a check
fails, plus one small authorization ergonomic.

## Proposed changes

### 1. Distinct, actionable 403s in `requireDestination` and `checkPost`

Replace `denied()` on the owner/participant check with:

> "Only the session owner can choose another channel. Ask the owner to tag the
> channel in a new message in this thread."

Replace `denied()` in `memberRoom` **only when** `conversations.info` succeeded
and `is_member` is false (bot simply not invited) with:

> "Moyai isn't a member of that channel. Invite the bot, then ask the owner to
> tag the channel again."

Checks that could leak channel existence or workspace topology (unknown
channel, archived, Slack Connect / `localRoom` failures, revoked grants) keep
the generic `denied()` — the fix is only for states the requester can already
observe from inside Slack.

### 2. Let an owner confirmation authorize a teammate's request

Today the tag must be in the *latest* owner message; an owner replying "yes,
post it" after a teammate's tagged request still fails (no tag in the latest
message, or `participants.size` trips). Reuse the existing `requestTs`
mechanism: allow `send_message` to pass the `ts` of an **owner-authored**
message in the current turn that tags the channel, and accept it in
`requireDestination` the same way local-channel redirects already do. The
authority stays with an authenticated owner message; it just doesn't have to
be the newest one in a busy thread.

### 3. Tell the agent the rules up front

Extend the turn instructions in `SlackTools.forTurn` so the agent asks instead
of guessing:

> "If a teammate asks to post in another channel, don't attempt it — ask the
> session owner to tag the channel in a new reply. If a send is rejected,
> report the rejection reason verbatim; it is a policy decision, not lost
> access."

### 4. Tests

Add cases to `packages/server/src/slack/tools.test.ts`:

- teammate-requested crosspost → owner-confirmation error text
- bot-not-member → invite error text
- unknown / shared / archived channel → still generic `denied()`
- owner confirmation via `requestTs` on a teammate-tagged channel → allowed

## Out of scope

Letting teammates authorize destinations directly, posting to channels the bot
is not in, and any change to Slack Connect handling.
