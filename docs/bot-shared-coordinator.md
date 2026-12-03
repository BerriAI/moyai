# Shared bot conversation

The [canonical bot architecture contract](moyai-bots-design.md) defines shared
knowledge, authority, audience, failure and release semantics.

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

## Questions and configuration decisions

Fresh shared-bot inputs select `RunScope.bot_clarifications` through
`moyai-bot-clarifications-v1` in the existing `TurnWorkflow`. A required question
releases the coordinator after result and workspace settlement. Its encrypted
Event retains the original requester, question and source authority while other
senders continue using the shared conversation. A validated answer queues a
fresh attributed `answer` input against current history, retaining the original
resource ceiling and connector-budget lineage. It does not restore the older
conversation snapshot.

Exact-action approvals stay in managed children. Typed schedule/peer proposals,
personal secret access, bot-owned secret changes and
[account consent/removal](bot-account-consent.md) use their domain review
permissions. Configuration consent cannot approve a provider action.
Output tools for account/secret/private-peer requests end the SDK step normally;
they do not pin a deferred approval in the coordinator.

Account consent reuses the encrypted Event and existing routing index,
`BotResources` and `BotConfigurationDispatch`. After accepted source completion
and settled work, the grant and a fresh input commit together. The input keeps
the original actor, payer, source and budget while loading current history.
Removal calls canonical revocation and creates no continuation. These are typed
domain transactions, not an additional engine, ledger or credential path.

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

The `False` clarification default is retained for old payloads. Marker-absent
histories retain their original behavior; a legacy SDK approval continuation
inherits its original mode even in a new workflow, and restored checkpoints keep
their saved mode. Native protocol 28 requires retirement of incompatible API,
worker, broker and coordinator owners before cutover. Rollback also requires
settling/cancelling incompatible pending work and retiring its workflows and
checkpoints under [the deployment procedure](pydantic-deployment.md).

Regression coverage exercises queue serialization and retries, web/Slack
history reuse, source-specific account permissions, revocation, independent
bots, source-bound controls, approval continuation, child ownership after
restart, and unchanged historical receipt defaults. SDK transport fixtures are
supplementary; actual baseline/final application proof is required for delivery.

Final live proof on frozen runtime `6ca6fa03` passed: baseline questions held
the shared session and queued the second sender; the final detached question
allowed that sender to finish first. The answer used `CURRENT_OTHER_SENDER_742`
from current history and displayed `Launch color: Blue`. Real account consent
and UI revocation after membership loss also passed, as did a legacy approval
continued after replacement of all runtime roles.

The [audit evidence status](bots-architecture-audit.md#activation-and-evidence-status)
records exact revisions, runtime source equivalence and artifacts. Live Slack
activation, actual GitHub creation and analytics proof, and production
cutover/rollback remain unqualified.
