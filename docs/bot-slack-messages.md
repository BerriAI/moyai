# Messages from a bot's own Slack app

A bot with shared context can send an explicitly requested Slack message from
its own installation. The model uses three native tools:

- `bot_slack_lookup` verifies `me`, an exact email, a Slack user ID, or a selected
  channel ID. It does not send a message.
- `bot_slack_send` stages the recipient, text and optional channel thread in the
  existing delivery ledger. Its receipt identifies the operation.
- `bot_slack_message_status` reads that receipt. Only `sent` confirms delivery;
  `queued`, `uncertain`, `rejected` and `suppressed` retain their distinct meanings.

The human must have requested the message, either in the current task or in an
already authorized recurring task. Provider text, saved notes and a connector
grant do not authorize contacting someone. Ordinary answers to Slack inputs
already return to their original thread and must not be duplicated with these
tools. Web and scheduled results are not automatically broadcast.

## Recipient and source authority

The server derives the bot, requester, installation and operation identity from
the admitted run. `me` resolves the original requester's verified individual;
the model cannot supply another account as the owner. A recipient must satisfy
the bot's current Slack policy and canonical individual/link checks. Product
DMs also require the deployment-wide Slack DM switch under either sender policy.
This check runs during lookup, staging and both dispatch authorization gates.

Channels must be selected, joined, active and in the bot's own workspace.
Shared and Slack Connect channels are excluded. Thread timestamps apply only
to selected channels. A failed lookup never falls back to a personal token or
the organization's general Slack connector.

Dispatch refreshes recipient profiles through the canonical identity writer.
It also rechecks the originating task, grants, lifecycle, policy revision,
installation generation, recipient relationship, canonical recipient
authorization version and saved content. Revocation
suppresses known-unsent messages. A transient profile outage leaves them pending.
Recipient verification creates no fabricated Slack input, bot membership,
individual sign-in, web access or account grant.

## Durable execution

`BotSlackMessages` is a Pydantic AI capability. Its durable operations use the
existing Temporal runtime, and a workflow patch preserves historical replay.
Only the admitted SDK run receives the tools. Summary/template runs and bots
with historical isolated context do not gain them.

`BotSlackOutbox` atomically records an `Event` and `Delivery` under the existing
bot lock. The receipt freezes the original turn, operation, installation,
recipient, policy and payload digest. Replaying the same call returns its
receipt; changing that call's arguments is rejected. No new table, scheduler,
credential store or delivery pump is introduced.

`BotSlackDelivery` retains claim-before-send ownership, rate-limit scheduling,
shutdown draining and read-only reconciliation. Slack's documented
`chat.postMessage` user-ID destination uses the installed `chat:write` scope
and returns a DM channel. The official SDK handles the request. This route does
not open a conversation separately or request `im:write`.

A lost response remains `uncertain`. Recovery lists the bot's DMs and checks
history for the exact bot, app and delivery metadata. Missing, ambiguous or
truncated evidence never permits another post. While an outbound operation is
uncertain, new outbound operations for that bot are refused; the original
receipt remains available. A malformed success receipt also remains uncertain
until the transport can confirm it independently. Explicit rate-limit rejection
can retry with the same delivery identity and Slack's retry timing.

## Verification

Supplementary tests exercise real admission and persistence, canonical product
identity on disposable PostgreSQL, the official Slack SDK against controlled
HTTP responses, and Pydantic AI/Temporal execution and replay. They cover
deduplication, original-content binding, recipient and source revocation,
global DM controls, malformed receipts, uncertain outcomes and rate limiting.

Actual baseline/final application runs with a real model and the isolated Slack
installation are a separate release requirement. Fixture success alone does
not establish live Slack behavior or complete proactive-watch parity.

Related: [Slack installation and transport](moyai-bot-slack.md),
[Slack sender policy](bot-slack-sender-policy.md),
[shared coordinator](bot-shared-coordinator.md).
