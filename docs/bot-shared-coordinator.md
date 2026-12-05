# Shared bot conversation

New bots use one native coordinator session for web messages, authorized Slack
inputs, peer requests and scheduled work. Each input has its own turn and
authority receipt. The existing session queue and Temporal runtime serialize
execution; no additional scheduler or agent loop is introduced.

The bot's conversation and working files belong to the bot. Authorized users
can ask it about that shared context. Provider grants still filter by the
originating source, and every operation rechecks its admitted authority.
Changing account access retains existing knowledge and files; it does not
retain permission to call a revoked account. Bot secrets remain in the existing
credential broker and use its execution checks.

When a web requester is asked one required clarification, the coordinator saves
the question for that person and releases the execution slot after the turn
settles. Another member's task can finish while the question remains in chat
and **Needs you**. Chat shows up to three recent questions; older questions can
be answered in the paginated inbox. Only the requester gets the answer controls.
Ordinary questions and answers are part of the bot's shared conversation.
Answering queues an attributed input using the current conversation and the
original task's permissions. Restarting the bot makes questions from the old
coordinator stale. Optional questions, mixed requests,
approvals, and questions from children or Slack keep their existing controls.
Recorded workflows from before this change keep their original waiting behavior.

## Source and ownership

`BotSharedCoordinator` records the creation policy. Admission freezes
`conversation_scope` in `BotExecutionAuthority`, and authorization checks it
against persisted policy. Missing policy or a missing field in a historical
receipt means the existing audience isolation.

In shared mode, session ownership is the web coordinator's bot ownership.
The authority's `audience` remains the original Slack audience so account
and peer grants cannot expand merely because the session is shared.
Children inherit that source authority and retain their own native sessions.
The model's prepared input includes verified sender and source metadata so later
turns retain attribution in shared history; the stored authored message remains
unchanged.

Conversation keys include bot, session and model. Working-file scope includes
the bot. Neither key changes with the originating audience or granted accounts.
Preparation retains shared messages after an account change, rebuilding the SDK
conversation without old deferred requests or workflow state. Current grant
checks remain separate from historical messages.

## Slack routing

`BotSlackSubscription` represents an installed Slack app's channel and thread.
It has no session binding. Historical `BotSlackThread` records retain their
original unique session ownership.

Every shared Slack receipt freezes its original coordinator session and reply
destination. `BotSlackTurnRoute` is an indexed lookup for thread-specific
controls; sealed source authority remains authoritative. Default status and stop
select that thread's latest root turn, never a later web turn or another thread.
Explicit task controls still require the same verified sender and thread.
Native Stop cannot cancel a single turn while unrelated work is queued, so the
existing refusal remains.

Only Slack-origin results enter Slack delivery. Web and scheduled output are
not automatically broadcast. Child questions and approvals use their original
source; child final answers return through native delegation. Restart creates a
new coordinator without retargeting children or their source destinations.

## Compatibility and verification

Schema v53 adds three tables through both the offline migration registry and a
frozen online expansion. It does not union old transcripts, change historical
plan identities or backfill existing bots.

Regression coverage exercises queue serialization and retries, web/Slack
history reuse, source-specific account permissions, revocation, independent
bots, source-bound controls, approval continuation, child ownership after
restart, and unchanged historical receipt defaults. SDK transport fixtures are
supplementary; actual baseline/final application proof is required for delivery.
