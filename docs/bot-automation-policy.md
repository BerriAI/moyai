# Bot automation approval policy

Each bot has an **Auto-approve automations** switch on its Automations page.
It defaults to off, including for historical bots. Can configure is required
to read or change the setting. Changes use the bot's current revision and are
attributed in its encrypted administration history.

With the switch off, direct web and verified Slack requests retain the existing
exact-call approval flow. Creation saves paused, and enabling is a separate
approval. A scheduled coordinator can still complete its originating monitor
through the existing occurrence-scoped completion tool.

With the switch on, a direct requester with Can configure can ask the bot to
create, enable, edit, pause or retire its own schedules without approval cards.
A natural scheduled coordinator run has the same schedule-management tools.
Its authority comes from its persisted occurrence and original bot owner;
instructions, model arguments and request keys cannot manufacture it.

Creation and editing still use the canonical paused mutation. The bot explicitly
enables the result when the requested work should run, without another approval
card. Keeping these two existing operations preserves their separate receipts
and scheduler reconciliation. Saving or pending synchronization is not proof
that a schedule is ready or has run.

The setting does not grant schedule management to use-only Slack senders, child
sessions, peer bots, manually triggered automation turns or personal automation
sessions. Other-bot schedules and personal schedules remain inaccessible.
Existing account, payer, lifecycle and source checks continue to apply.

The SDK reads policy through a durable operation when preparing its tools.
The canonical writer checks it again under the bot/automation transaction
locks before a mutation. An exact SDK approval can authorize that call when
auto-approval is off. Changing the policy increments bot authority, so queued
work, running work and deferred calls admitted under the previous policy
cannot reuse it. Existing schedule definitions remain enabled; later occurrences
capture current bot authority.

The policy uses one additive table, registered in both native schema registries.
No historical row is backfilled with automatic authority. Temporal patch
`moyai-bot-automation-policy-v1` preserves old tool preparation during replay.
The implementation uses existing Pydantic AI approval handling, Temporal
scheduling, canonical operation/effect receipts and the generated API client.

This matches the owner/coordinator behavior reported by the reference customer
bot. Reference behavior for use-only requesters and children remains unverified.
An organization-wide administrative override and routing approvals from
scheduled runs while this switch is off are not implemented here.

Local deterministic tests are supplementary. Actual baseline/final Moyai,
real-model and live Slack qualification plus genuine media are required before
this change is delivered as a qualified PR.
