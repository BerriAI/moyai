# Bot-to-bot access

Under **Sharing → What it can access → Your bots**, a creator can give one bot
access to another bot they created. Review both revisions and acknowledge that
everyone who can use the source bot, including people added later, can reach the
target through it. The target's **Who can use** page lists incoming bot grants.
Source configurators and target sharers can remove a grant from their respective
pages. Archiving or deleting either endpoint retires its incoming and outgoing
grants; unarchiving never restores them.

This first slice covers explicit grants between a creator's own bots and web
conversations. It does not implement requests between different creators or
export web history to Slack. Those remain separate work.

## What a grant permits

- Discover the admitted target's name, purpose and active/paused state.
- List its current web conversation and managed sessions using the existing Work
  projection, and read bounded pages of their public transcript.
- Send an assignment to its current web conversation. The target uses its own
  instructions, selected model, payer and explicit account grants.
- Wait for the accepted outcome of that assignment, including native approval
  continuations. A later human message cannot replace the assignment's result.

It grants no settings changes, memory-file access, approvals, direct human
membership, or Slack transcript access. The initiating human remains the
attributable requester of the target task. Messages display the source bot and
that requester; they do not masquerade as a new human instruction.

Human sharing and access-request approval retain the existing explicit
history/resource acknowledgment and explain that existing bot grants extend to
the new audience. Both bot revisions must still match when a peer grant commits.

## Runtime and revocation

`BotPeers` owns directional grants and administration. `BotPeerExecution`
reuses native `BotExecution` admission, input receipts, sessions and turns.
No synthetic user or additional agent runtime is created.

An admitted task captures the exact outgoing grant IDs and revisions. Every peer
operation checks the live source task and those references. Target execution
also validates the original source turn, requester, input receipt and grant.
Removing membership, changing authority, revoking/replacing a grant, stopping the
source task or archiving an endpoint prevents affected queued work from executing.
Revoked results cannot be published as successful peer outcomes.

The causal bot path may contain at most eight distinct bots; returning to a bot
already in that path is rejected. This limit and the web-only scope are Moyai
design choices, not claims about undocumented Devin behavior.

SDK tool-call identity and source-turn identity deduplicate sends across targets
and changed arguments. Administration takes bot locks in stable ID order.
The source actor lock serializes concurrent peer inputs. Schema v49 registers the
same table in the explicit migrations and frozen online expansion plan.

Peer references participate in the conversation context key. Changing them stops
implicit reuse of conversation context captured under old access. Bots created
before schema v52 also use those references in their memory namespace. New bots
retain their explicitly saved, bot-owned knowledge across access changes; see
[shared memory](bot-shared-memory.md). Saved knowledge never authorizes a new
peer or provider call.

## SDK tools and limits

The capability supplies `bot_peer_list`, `bot_peer_sessions`, `bot_peer_read`,
`bot_peer_send` and `bot_peer_wait`. They are available only to the admitted root
agent of a web bot task with captured grants, including native managed children.
Every model tool call still passes through `Authority.wrap_tool_execute` and
`ToolCaller.call`.

Pydantic AI durable operations own the short database operations. Temporal owns
wait timers and replay, so waiting holds no database connection or activity slot.
Tool availability reads the captured scope without a database activity during
tool preparation. Old workflow histories keep tools disabled through a Temporal
patch marker.

Each bot supports up to 50 active outgoing and 50 active incoming grants. The
creator picker returns up to 50 matches and indicates when search should be
narrowed. Session pages contain at most 100 entries. Transcript pages contain at
most 100 messages, 12,000 characters per message and 48,000 characters overall;
responses expose truncation and a continuation cursor. Result text is capped at
48,000 characters. One wait is at most 60 seconds.

## Current approval limitation

If the target asks a question or needs approval, its existing controls require
the original requester and direct target access. A person with only mediated
access cannot answer that request yet. Another bot cannot approve for them, and
another target member cannot impersonate them. The waiting tool reports this
limitation. A source-bound human response flow is separate work.

## Verification

Domain tests exercise grant scope, revisions, archive/deletion, bounded lists,
nonmember execution, result continuations, child tasks, context retirement and
revocation. PostgreSQL tests exercise canonical identity and concurrent duplicate
submissions. SDK/Temporal tests execute both bots with a deterministic model, wait
with one activity slot and replay both workflow histories.

Browser fixtures exercise the real React controls, acknowledgments, search,
conflicts, incoming revocation, permission loss and both themes at 320, 768 and
1440 pixels. These tests supplement actual baseline/final application proof;
they do not establish live provider or model behavior.
