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

## Why the gate exists today

Cross-channel posting is owner-gated: only the latest authenticated owner
message can select a destination, teammates can steer work but not authorize
publishing, the bot and requesters must be members of the target, and Slack
Connect / shared channels are excluded. The point is that a destination can
only come from an authenticated human message, never from thread content the
agent read (pasted logs, retrieved messages, a prompt-injected "post this to
#general").

Owner feedback: the owner-only part is too strict — anyone working with Moyai
in the thread should be able to ask for a cross-post. So this proposal has two
parts: **relax who can authorize** (section 0) and **make every remaining
rejection actionable** (sections 1–4).

## Proposed changes

### 0. Let any authorized requester pick the destination

In `requireDestination`, drop the owner-only check
(`author.data.senderId !== this.binding.senderId || this.participants.size`)
and instead accept a channel tagged in the latest authenticated message from
**any authorized requester** — the owner or a teammate already admitted by the
steering checks (`/allow`, membership-verified). Keep everything else:
the tag must be in an authenticated Slack message (injection still can't pick
a destination), bot and requesters must be members of the target, Slack
Connect / shared channels stay excluded, and DMs stay owner-only.

Tradeoff to sign off on: a steering teammate can now direct session output to
any local channel the bot and they are both in. That's the behavior the owner
wants ("it's not a big deal" internally); the membership check means they
can't reach a channel they couldn't already read.

### Remaining devEx fixes

### 1. Distinct, actionable 403s in `requireDestination` and `checkPost`

Replace `denied()` on the requester check with:

> "Tag the target channel in a new message in this thread so Moyai knows the
> destination came from you."

Replace `denied()` in `memberRoom` **only when** `conversations.info` succeeded
and `is_member` is false (bot simply not invited) with:

> "Moyai isn't a member of that channel. Invite the bot, then ask the owner to
> tag the channel again."

Checks that could leak channel existence or workspace topology (unknown
channel, archived, Slack Connect / `localRoom` failures, revoked grants) keep
the generic `denied()` — the fix is only for states the requester can already
observe from inside Slack.

### 2. Don't require the tag to be the newest message

Today the tag must be in the *latest* message; a reply of "yes, post it" after
a tagged request fails because the tag is no longer newest. Reuse the existing
`requestTs` mechanism: allow `send_message` to pass the `ts` of an
authenticated requester message in the current turn that tags the channel, and
accept it in `requireDestination` the same way local-channel redirects already
do. Authority stays with an authenticated Slack message; it just doesn't have
to be the newest one in a busy thread.

### 3. Tell the agent the rules up front

Extend the turn instructions in `SlackTools.forTurn`:

> "To post in another channel, the requester must tag it in their message; if
> no one has, ask for the tag instead of attempting the send. If a send is
> rejected, report the rejection reason verbatim; it is a policy decision, not
> lost access."

### 4. Tests

Add cases to `packages/server/src/slack/tools.test.ts`:

- teammate-tagged crosspost → allowed (new behavior)
- crosspost with no tag from any requester → tag-request error text
- bot-not-member → invite error text
- unknown / shared / archived channel → still generic `denied()`
- tag in an older same-turn message via `requestTs` → allowed
- DM destination from a teammate → still denied

## Out of scope

Posting to channels the bot is not in, destinations taken from thread content
rather than an authenticated message, and any change to Slack Connect handling.
