# Moyai Bots architecture contract

Reconciled December 3, 2026. This is the canonical product and runtime contract.
Requirements below are release criteria, not a claim that every requirement is
implemented or qualified. Specialized bot documents describe their modules;
where older prose conflicts, this contract takes precedence. Git history retains
the earlier design.

## Product model

A bot is a persistent identity around Moyai's existing agent engine. It owns its
instructions, account grants, knowledge namespace, coordinator, tasks, promises,
usage and lifecycle. It is not a permanently running process or a new agent
framework. The Bots tab supports multiple independent bots, including PR,
Calendar, customer-management and chief-of-staff roles.

New bots are private to their creator and use shared bot knowledge and a shared
coordinator. Adding a member, granting an account, allowing Slack senders and
allowing output to a Slack destination are distinct operations. They do not
implicitly authorize one another. Separate bots provide separate knowledge
and account domains.

One shared bot is one shared knowledge domain. Authorized participants can ask
about its saved knowledge and conversation. Restricting future connector calls
cannot make facts already saved into that bot confidential from another allowed
participant. A different confidentiality requirement needs a different bot.
Account givers must understand this sharing contract when granting access.

Legacy bots without shared-policy records retain their existing isolation.
There is no automatic union of their transcripts or memory namespaces.

The sender, executing bot, account giver and payer remain distinct. Scheduled
work and children use captured bot authority; they never inherit the most recent
human's ambient credentials. Model output, instructions and saved memory cannot
grant authority. Approvals bind to the exact action and eligible human.

Revocation prevents new dispatch at current-authority checks. An already-sent
request may complete; retain its factual receipt while refusing newly
unauthorized content release. Revocation does not erase historical knowledge
or recall external messages. Pause, archive, delete and restart are separate
operations. Unarchive leaves a bot paused; resume is explicit.

Current spending limits are admission thresholds using settled usage. Work
already in flight can overshoot. Do not describe these limits as reserved funds
or hard caps without implementing and qualifying a reservation policy.

## Existing technology and module ownership

Keep the modular monolith and existing API, coordinator, broker and worker roles.
Use Temporal for durable execution, waits, signals and schedules; Pydantic AI and
Harness for agent/tool/memory interfaces; PostgreSQL and existing stores for
product state; official SDKs and MCP for providers; and existing OpenTelemetry
reporting. Do not introduce a parallel queue, agent framework, scheduler,
authorization server, vector database or effect ledger.

These are six code modules, not six services:

| Module | Small interface | Owns and reuses |
| --- | --- | --- |
| Bot administration and authority | Configure, share, grant, revoke, control, authorize | Bot identity/revisions, giver/payer checks, `BotExecution`, existing identity and secret stores |
| Input and execution | Admit attributed input; inspect/cancel its receipt | `TurnAdmission`, transactional input identities, session claims, coordinator and managed children |
| Connector access | Discover permitted tools; execute under captured authority | SDK toolsets, source availability, schema provenance, bounded discovery/retry, `ConnectorError` |
| Knowledge and work records | Versioned memory and task/promise operations | Harness memory stores, bot namespaces, operation receipts, optimistic concurrency and provenance |
| Wakes and schedules | Persist timing; reconcile an occurrence into normal admission | Temporal schedules/promises, transactional sync intent, overlap/expiry/lateness |
| Effects and delivery | Reserve, claim dispatch, record, reconcile | Existing `Effect`, `Delivery`, publication journal, approvals and provider receipts |

```mermaid
flowchart LR
    I[Web / signed Slack input / Temporal occurrence] --> V[Verify source identity]
    V --> A[Transactional input admission and captured authority]
    A --> E[Temporal and Pydantic AI execution]
    E --> K[Bot knowledge and work records]
    E --> C[Authorized connector operations]
    C --> R[Durable external-effect records]
    R --> O[Authorized replies and notifications]
```

Adapters keep their source-specific verification: Slack signature and verified
profile, web membership, schedule owner and peer policy. They then call shared
admission, workload and receipt interfaces. Do not consolidate distinct identity
checks into a permissive universal check.

## Connector contract

An unavailable optional source cannot abort the whole turn. Healthy sources,
permitted saved knowledge and an honest explanation remain usable. A failed read
is never represented as a successful empty result. Saved observations retain
source and observation time until a fresh provider read supplies new evidence.

Use SDK composition and wrappers at the shared connector seam. The same policy
covers MCP, personal OAuth and routed/native providers, including ordinary chats.
Provider schemas, validators, transport and approvals remain SDK-owned. Cached
definitions are an optimization, never authority; reconstruction and dispatch
recheck current scope and validate the recorded schema.

Reuse `app/connector_errors.py`. Preserve code, dispatch evidence, retryability,
status and retry timing, plus host source ID, phase (startup, listing,
reconstruction or dispatch) and observation time. Add a standard schema-change
code. A confirmed result belongs in its existing result/effect receipt, not in
an error. Legacy `ConnectorError` also represents local failures: only explicitly
classified provider failures are optional. Local authority, cancellation, mixed
fatal exception groups and programming errors must remain fatal.

Bound source discovery and the whole discovery phase. One source's context must
enter and exit in the same task; do not transfer AnyIO cancellation scopes across
tasks. Use SDK toolset composition with concurrent, operation-owned discovery.
The initial implementation uses 15 seconds per source and 30 seconds total;
these are application defaults to qualify, not a claimed industry standard.
Exhaustion produces a source status, with no hidden retry on reading that status.

Inventory transport, SDK, Temporal and model retries. One operation has one
reviewed elapsed/attempt budget. Retry only reviewed reads or writes with proven
idempotency/known-unsent evidence. A new model tool-call ID cannot reset an
exhausted source budget. Respect provider Retry-After within the budget. Remote
401/403 is provider access state, distinct from Moyai's current authority.

MCP protocol errors can become SDK `ModelRetry` even when completed tool errors
are configured as failed. Route that translation through the same policy.
MCP read-only annotations are trusted-server hints, not independent permission;
prefer provider-side read-only credentials and scopes.

### Durable source allowance

`ToolCaller` remains the single model-tool invocation owner. The connector module
reserves a source allowance immediately before SDK discovery or dispatch; it
does not schedule retries. PostgreSQL retains one small source record under the
authenticated input's lineage. Approval resumes, managed children, bot peer
requests and generated goal/swarm continuations inherit that lineage. New
authenticated human input is distinct. History segments and model tool-call IDs
never identify an allowance.
An independently admitted schedule/promise occurrence is a new input governed
by its persisted wake policy and the bot admission limits; a tool retry or child
is not an occurrence. Wake admission limits remain a release prerequisite.

The initial policy allows three failed, unknown or currently active attempts per
input/source, with 180 seconds of failed/reserved I/O capacity. Each discovery
reserves at most 15 seconds and each dispatch 60 seconds. Confirmed successful
operations refund their reservation; failed operations retain an attempt and
their elapsed time. Worker loss or cancellation retains the full reservation.
Age never refunds it. These are application policy defaults for
qualification, not claimed universal best-practice numbers. A source's policy
is frozen on first use so a worker restart cannot silently enlarge it.

Reserve and settle use short transactions, with no provider I/O under the lock.
Idempotent settlement cannot double-refund capacity. Provider Retry-After is
persisted; attempts before it expires are refused without sleeping a worker.
Reviewed authentication denials close that source for the input. A host refusal
has origin `policy`, distinct from provider and local authority failures. Healthy
sources remain usable. Unavailability during cached-tool reconstruction retains
its source failure instead of being reported as a changed provider schema.

Google reads disable their SDK retry loop under this allowance. The official
httplib2 connection hook fences its implicit resend too, and the request-local
deadline follows synchronous work into its thread. Cancelling an await cannot
kill that thread: an in-flight socket read may still finish within its transport
timeout, but no subsequent paginated request may start after the deadline.
That uncertainty stays charged. MCP stream reconnection remains SDK-owned and
inside the enclosing operation deadline; it is distinct from sending another
business operation. Canonical repository publication journals and local
status/reconciliation tools retain their existing operation owners.

The `moyai-connector-budgets-v1` Temporal patch enables the policy for new
execution; older activity payloads default off. Schema v60 adds the source
record and a nullable host-authored lineage column. Old writers do not propagate
that lineage, so the existing mixed-writer drain gate also applies here.

## Effect state and uncertainty

Do not claim exactly-once external writes. Commit one admission per logical
identity/payload, and use stable operation identities, dispatch claims and
provider idempotency keys where available. Reuse provider-specific ledgers that
already own these guarantees; a generic error never overrides their evidence.

| Observed outcome | Required transition |
| --- | --- |
| Definitely not dispatched | Settle only an untouched reservation as known-unsent; a policy-authorized retry retains operation identity |
| Explicit operation-specific rejection | Record the rejection; do not infer it from every HTTP 4xx |
| Confirmed | Record provider evidence, including a late receipt after cancellation/revocation |
| Partially completed | Preserve each confirmed part and reconcile the failed/unknown part; never resend the entire multipart action |
| Dispatch may have happened, result lost | Preserve uncertainty and fence duplicate writes; reconcile by provider evidence |
| Advertised tool removed/changed | Refuse before dispatch; settle only the new untouched reservation, never an earlier unknown attempt |

HTTP408 is not evidence that a write was rejected before execution. Structured
metadata drives effect transitions. JSON text inside `ToolFailed` is model text,
not machine-readable state. A failure dictionary must not become an ordinary
successful tool return that the SDK's after-execution hook confirms.

Initially serialize external writes across sibling sessions of one bot. Reads
and computation can remain concurrent. Use short transactional claims, never a
database lock held through network I/O or while waiting for a child.

Bot-wide serialization must ship with a complete uncertainty lifecycle: bounded
read-only reconciliation, visible needs-review status, an explicit age threshold
for escalation, and evidence-based settlement by an eligible human. Extend the
existing effect-resolution contract and audit trail. Age does not make an
unknown action known-unsent and never authorizes a resend. Reads, memory and
status continue while writes need review. If evidence cannot resolve the action,
say explicitly that writes remain blocked; do not promise automatic recovery.

The shared review API preserves dispatch/provider evidence and appends the
reviewer's identity, inspected receipt version, time and evidence to the existing
receipt and conversation audit. Concurrent review or newly arrived evidence
requires a fresh inspection. A partially confirmed action cannot be marked
wholly not executed. A human may settle verified partial completion only after
accounting for the remaining parts; settlement never resends the action. Late
provider confirmation remains authoritative and retains the original review.
The initial attention threshold is configurable through
`MOYAI_EFFECT_REVIEW_AFTER_SECONDS` (900 seconds by default); it changes the
visible attention status only, not the receipt state or dispatch eligibility.
The original requester or verified linked identity may review an accessible
receipt. For input admitted into a bot's shared knowledge and coordinator,
current Use plus Configure permission also permits review within that shared
audience. Recheck both under the bot's configuration lock at settlement; Share
alone is insufficient. Legacy isolated input never acquires this authority
retroactively. Fresh provider reads still require the bot's current resource
grant; settlement itself grants no provider access.

## Bot admission and liveness

### Coordinator turns and durable tasks have different lifetimes

A bot coordinator must remain responsive while its managed children work.
Completing a short acknowledgement turn does not complete the delegated task.
After accepting/delegating work, the coordinator releases its session claim.
The task, child sessions, captured authority and original reply route remain
durable. A child result, blocking question or explicit progress update becomes
an attributed input through the existing admission module.

This is an agreed Moyai design recommendation, consistent with Devin's documented
managed-child behavior; it is not a claim about Devin's internal implementation.
The legacy generic `InteractiveDelegation.after_output_process` keeps its parent
turn alive and may inject another model prompt after a 60-second child wait.
The shared coordinator's SQL session claim also blocks other root inputs.
Adding a concurrency counter alone cannot fix that behavior. The
`moyai-bot-coordinator-events-v1` workflow patch now selects short acknowledgement
turns for shared bot coordinators. Ordinary chat and legacy isolated bots keep
their existing lifetime. Qualifying the new lifetime remains a release prerequisite.

Completion inputs use child identity plus the saved terminal revision as their
idempotency key. Intermediate updates may coalesce only under an explicit
persisted policy; terminal results and blocking questions must not be discarded
by that coalescing. SQL records, not delivery of a signal alone, establish what
happened. Reconciliation recovers lost notifications after process restart.
An idle coordinator waiting for children must not call the model periodically.

Each continuation uses the original task's requester, bot, resource ceiling,
source/thread and destination acceptance revision, rechecked against current
authority. It loads the current shared coordinator history; it must never
overwrite intervening conversations with an older parent snapshot. Inputs with
different authority remain separate turns. A child result is evidence, not new
permission. If the original destination is no longer authorized, retain the
result in the authorized web/task/Needs-you view; do not route it to whoever
spoke most recently.

Recycling the coordinator must preserve durable task records and reconcile the
actual child state. It cannot revive cancelled work or replace old grants with
current ambient authority. Cancel/archive/failure must leave explicit task
states, and pending/blocked work must be visible without relying on model memory.

The implemented transfer is in `bot_coordinator_events.py`, inside input and
execution. `DelegatedSession`/`DelegatedTurn` retain task ancestry; encrypted
`Event` rows retain watches, updates, outcome revisions and dispositions.
The existing dispatcher reconciles SQL and transfers an event to
`BotInputReceipt` + `Turn` + `BotTurnAuthority` in one admission transaction.
Duplicate dispatchers serialize on existing actor/bot/session fences. An earlier
pending update from the same task must be admitted or withheld before a later
one can overtake it. No new queue service, scheduler or model loop is introduced.

An acknowledgement releases the coordinator's ordinary session claim.
`spawn_agent` and task dispatch remain asynchronous; the coordinator's
`wait_agent` is a nonblocking inspection, and synchronous `delegate_task` is
unavailable in this mode. Child outcomes use child ID, generated turn ID and
saved status as the revision identity. Questions do not settle a watch; an
authenticated answer continuation can produce a later terminal revision.
Explicit progress retains its command receipt independently of event admission.

Admission loads current coordinator history without copying the parent's old
snapshot. The generated turn retains the original child authority and source
budget lineage. Revocation, archive or cancellation withholds execution while
retaining evidence. Spending-threshold and authority-service outages leave
pending events retryable. Recycle can deliver a verified outcome through the
current coordinator to the original Slack route and consent revision.
The existing deterministic Slack question/approval path owns question delivery;
the coordinator's corresponding notification is not automatically posted again.

This is a tested component layer, not complete A10 or release qualification.
The eight-pending-update guard is not a complete bot workload limit. Total
admission/execution bounds, child wait capacity, fairness, overload notices and
visible withheld-event dispositions remain
required before a release. Component and controlled-model Temporal/replay tests
do not replace actual baseline/final app and live-provider proof.

### Progress is coalescible; decisions and outcomes are not

The `moyai-bot-progress-coalescing-v1` patch records a `latest-progress-v1`
policy for a new managed child. `BotChildProgress` stores one pending event,
one admitted progress turn and the next admission time. The default interval is
15 seconds, configured by `MOYAI_BOT_PROGRESS_INTERVAL_SECONDS` and frozen when
the child starts. Restarting or changing environment settings cannot shorten
an existing child's interval. Older watches without a policy row retain their
original behavior.

While a progress turn is outstanding, subsequent explicit updates replace only
the pending progress slot. Each send retains its immutable command receipt and
the superseded event remains evidence; retrying it cannot restore old content.
Admitted turns are immutable. A completed progress turn and an elapsed interval
are both necessary before admitting the next one. An approval continuation of
that turn remains outstanding in the same slot.

A blocking question or terminal outcome absorbs the latest pending finding as
reference context, keeps its own distinct event identity and bypasses progress
throttling. It can also pass a sibling's delayed progress. These transitions
hold the existing child/actor/bot admission fences; no timer or model polling
loop is added. This bounds progress work per child, not total bot work or
historical receipt storage. Overall admission limits are still required.

### Activation and compatibility

[`workflow.clarification_mode`](../native/src/moyai/workflow.py) enables
`RunScope.bot_clarifications` for fresh shared-bot inputs through the Temporal
patch `moyai-bot-clarifications-v1`, together with coordinator events and captured
`conversation_scope="bot"`. Each tool still checks its own source, role and
authority.

The `False` field default preserves older payloads. Histories without the patch
keep their original behavior; SDK approval continuations inherit the originating
decision mode even though they start a new workflow. Restored checkpoints keep
their saved mode, including `False`. Ordinary chats, legacy audience-isolated
bots and managed-child approval lifetimes retain their existing contracts.

Native protocol 28 covers this activation, decision-mode inheritance and typed
account consent/removal. Retire all previous API, worker, broker and coordinator
owners before cutover under the existing cluster/role compatibility checks.
Replay compatibility does not authorize mixed writers or unrestricted rollback.
Follow [the deployment contract](pydantic-deployment.md) to settle or cancel new
pending work and retire incompatible workflows/checkpoints before rollback.
Preserve decision and consent receipts.

Final local actual-app proof passed on frozen runtime commit `6ca6fa03`:
detached questions allowed a second sender to finish before the answer, which
used current shared history; exact account consent made one real Cloudflare MCP
tool call and supported UI revocation after membership loss; and an old pending
approval completed after all runtime roles were upgraded. This documentation
follow-up preserves runtime source equivalence with that tested revision.
Live Slack activation, actual GitHub creation and analytics proof, and production
cutover/rollback remain unqualified. Controlled SDK/Temporal, PostgreSQL and
browser checks remain supplementary; full parity criteria still apply.
See [the audit's evidence status](bots-architecture-audit.md#activation-and-evidence-status).

### Human decisions must not pin the shared coordinator

Activated shared coordinators detach required questions after settlement and
remain available to other senders. An answer creates a fresh attributed input
against current shared history. Legacy required questions and exact-action
approvals still retain the session's active turn and deferred conversation;
they are not converted into detached questions during upgrade.

Use managed child lifetimes for task execution that can require exact-action
approval. Keep the action and eligible approver bound to the existing approval
record. A coordinator clarification is a durable pending item under its original
task, requester, resource ceiling and reply route. Answering it admits a new
attributed input against current shared history; it must not reopen an old
coordinator snapshot. Resource-access decisions use their existing owner checks
and versioned grant operations, followed by a new attributed input. Recheck the
approver when applying the decision; cancelled or superseded items return a stale
result without changing grants or executing the action.

This is the agreed Moyai design direction after Devin review, not a claim about
Devin's undocumented internal handling of simultaneous senders. Keep ordinary
non-bot deferred-turn behavior. Reuse the existing question schemas, answer
validation, controls and managed tasks; do not add a conversation-merge engine.

Keep three kinds of operations distinct at the host/tool boundary:

- External actions that require exact-action approval execute in managed children.
- Bot configuration proposals belong to their typed administration services:
  access, schedules, network policy, usage limits, secrets, bot creation and
  access removal. The eligible person applies a versioned configuration decision;
  the coordinator does not retain its active turn while awaiting it. This is a
  boundary requirement, not a claim that all of these configuration cards exist.
- Already authorized memory writes and Slack replies remain in the existing
  memory service and per-bot outbox. They do not need a child merely because
  they write state.

Devin's follow-up review found no documented external-action case requiring a
coordinator approval lifetime. Its Bot-level cards change configuration; its
coordinator memory and Slack writes fit the existing host-owned services. Enforce
these distinctions in capabilities and dispatch, not only in agent instructions.

`bot_tool_placement.py` applies this execution policy to activated shared
coordinators. It uses the SDK's validation/execution hooks and
`handle_deferred_tool_calls`; it does not add another invocation wrapper,
approval engine or delegation loop. `Authority.wrap_tool_execute` remains the
single caller of `ToolCaller`.

Static approval tools, external-execution tools, task credential requests and
browser sign-in are refused before their bodies can create a pending request.
An already-approved call cannot bypass placement. The SDK's deferred handler
catches target-dependent, argument-validator and runtime approvals too, returning
an explicit denial rather than retaining a coordinator approval. The model may
then assign the task through ordinary managed-child admission. No child is
automatically spawned and no approval is inferred from a clarification.

Known configuration approvals return the administration route, never the child
route. Typed paths below cover schedules, cross-owner peer proposals, private
peer connections, personal secret access, bot-owned secret changes and account
consent/removal. Remaining configuration domains keep their canonical settings
paths and remain full-parity work; activation does not invent missing cards.
An already-authorized configuration operation can still use its canonical
service, which rechecks current authority. Native memory and Slack outbox writes
also retain those service checks. In a mixed tool response, a genuine SDK
clarification stays pending and completed allowed writes retain their receipts.
Unexpected external deferrals return a failure with no fabricated human answer;
they do not clear an uncertain effect or authorize repeating it.

Repeating the same refused operation consumes the SDK's tool-retry allowance.
The policy recognizes its prior refusal from the current SDK run's recorded
tool returns, so recovery does not reset an in-memory counter and older turns
do not consume the new turn's allowance. This is a local repeated-call bound,
not the still-required total input-lineage admission/spending limit.

### Typed schedule proposals

`BotScheduleProposals` is an internal part of the existing automation module.
`automation_propose` records an exact create/update/enable/pause/retire intent and
returns a receipt immediately. It uses the current admitted human input and SDK
tool-call identity, not a model-supplied owner, bot, operation key or approver.
The activated shared coordinator exposes this tool; ordinary chats, children and
old activity payloads do not. Existing policy-authorized direct mutations retain
their existing automation path.

An authorized bot user can propose; only a currently eligible Can configure
person can read the administration card or apply it. The original sender,
configurer and bot payer remain distinct. Bot definition validation rejects
personal accounts, repositories and external event settings after host-owned
bot identity is assigned. A proposal never grants an account or imports personal
automation authority.

Existing encrypted Event records hold the typed immutable intent, source,
revision, expiry and attributable resolution. The canonical automation Operation
holds the mutation receipt. The automation module's private `_mutate_locked`
method is shared by ordinary mutations and proposal application, under its
existing PostgreSQL writer fence. Applying the exact stored body, recording the
Operation and closing the proposal commit together or roll back together.
The browser supplies only a proposal ID and decision, never a replacement body.
Duplicate clicks, including clicks by different reviewers, observe that same
resolution. Approval and cancellation serialize. Temporal synchronization runs
after commit and retains the existing pending-intent recovery.

Current original-source identity, bot authority, accounts, payer, target
revision, and configurer authority are rechecked when applying. A completed
coordinator turn may leave its proposal pending. Stop, failed source work,
changed bot settings and Recycle make the proposal stale. This initial policy
deliberately requires a new proposal after Recycle; it does not relax generic
execution authorization or infer consent from a later conversation. Stale and
expired proposals retain a visible reason. Review reads retire known changed
revisions/lifecycle/expiry; source authority receives its full check on decision.
Read projection never acquires a previous sender's identity lock after a bot
lock. Decision application refreshes the proposal and checks expiry after the
source fence wait, so a proposal that expired while blocked cannot mutate an
automation.

The initial policy allows ten pending schedule proposals per bot and expires
them after seven days. These are product defaults to qualify, not universal
industry-standard numbers. The writer transaction bounds pending admission.
Explicit replacement can supersede only the same requester's proposal for the
same target; it preserves the earlier audit record. There is no implicit
last-writer-wins replacement across people. Edits require a new proposal.

Needs you projects these records as permission requests for configurers and
links to Automations for review. Presentation dismissal cannot approve, cancel
or alter the source proposal. Automations shows the exact instructions, timing,
limits, effect and resolution; normal schedule management continues through the
existing editor. Create/update save paused and require a separate enable action.
No new queue, approval engine, scheduler, schema table or workflow is introduced.

Devin review `1796188307.002699` agrees with the product direction and recommends
current Can configure for bot schedule approval; that permission choice is a
design recommendation, not documented Devin internals. Its documentation states
that schedule approval may be optional and personal automation grants can only
be approved by their owners. Moyai retains its explicit auto-approve policy;
this change does not silently turn it on for private bots. Primary references:
[Bots](https://docs.devin.ai/work-with-devin/bots),
[Access and security](https://docs.devin.ai/work-with-devin/bots/access-and-security),
and [PostgreSQL transactions](https://www.postgresql.org/docs/current/tutorial-transactions.html).

This typed path is available under the activated contract. Network/usage and
bot-creation proposals remain separate full-parity work. Database/SDK and React
fixture checks are supplementary; actual pinned baseline/final app and provider
qualification is still required.

### Typed peer proposals and private connections

`BotPeerProposals` is part of the existing peer administration module.
`bot_peer_propose_request` records an exact request/cancellation intent and
returns immediately. An attributed Can use sender can propose. Recording the
proposal creates no target access request, disclosure or grant. Only a current
source Can configure person can inspect it under Sharing → What it can access.

On approval, that configurer explicitly accepts disclosure of the source bot,
its audience counts, their own sign-in identity and the exact note. They become
the canonical request's consenting human; the original proposer remains
recorded separately. The existing `BotPeerRequests.edit_in` transaction applies
the saved intent and closes the encrypted Event together. The target's separate,
different-human Can share approval still creates the directional `BotPeerGrant`.
The model cannot supply the source acknowledgment, owner, reviewer or request
revision. A target ID is a reference, not permission to inspect its metadata.

The source lifetime and original identity are checked again before applying.
The source Session fence orders Stop/Recycle against decisions; the Event is
refreshed after acquiring that fence so a concurrent decision cannot replace an
already-applied result with stale state. Temporary authority outages leave the
proposal pending. Current source/request revisions, expiry and authorization
loss can close it without sending a request. Ten pending proposals and seven
days are initial product limits. There is no implicit supersession between
requesters or automatic replay of an expired intent.

`bot_configuration_proposals.py` shares original-source fencing, bounded request
admission and Session cancellation for known configuration kinds. It cannot
approve, invoke a tool or apply a mutation. Domain modules keep their own
permissions, schemas and transactions. Needs you shares a typed presentation
link for schedules and peer requests; it cannot settle either record. Personal
secret/account consent and bot-owned secret changes use their own giver or
configurer review policy. A shared projection cannot substitute one role for
another.

Private same-creator connections use a separate policy. Devin's
documentation permits a private bot to connect to its creator's other private
bots without confirmation; it does not promise use in the same running model
call. The existing Your bots UI already permits a creator-owned direct grant.
The activated chat path uses Pydantic AI's output-function interface:

1. The creator's current private web coordinator can discover a bounded list
   of owned private bot names. Discovery grants no access to their histories.
2. `bot_peer_connect_private` records one exact encrypted Event intent and
   returns text, ending that SDK step. It makes no grant. Existing answer and
   workspace settlement must accept and complete the source turn first.
3. The existing dispatcher waits until both bots have no live turns or
   unresolved effects. It rechecks the original identity, authority, lifecycle,
   captured revisions, expiry and effective audience.
4. The canonical peer grant, fresh attributed input and transition receipt
   commit in one transaction. A failure rolls back all three. The input uses
   the existing admission and Temporal execution path with fresh authority;
   its system message is not presented as newly authored human text.

The old SDK scope never expands. The continuation follows its original human
input and inherits its connector allowance. Eight automatic connection intents
per input, one intent per step, and seven-day expiry are bounded application
defaults. SDK tool retries cannot change a recorded target or reset those
limits. Stop/Recycle invalidates pending intents through the existing Session
fence. An unavailable request retains its intent while dispatcher pagination
lets other bots proceed.

Schema v63 adds `moyai_bot_private_peer_pending`, containing only pending Event
IDs. Intent creation and resolution update that lookup in the same transaction
as the encrypted Event. Stop/Recycle removes the corresponding IDs too.
Dispatch scans its primary key rather than historical Event content or kinds.
The lookup contains no second intent, authority, state machine or execution
owner. This uses the existing additive table expansion and keeps every older
schema receipt unchanged.
Older workers do not recognize `peer_connect` input or maintain the pending
lookup. The protocol-28 cutover requires coordinated retirement of incompatible
owners before activation; drain these inputs before any rollback to older code.

`bot_private_audience.py` proves effective audience by traversing incoming
active peer grants with deduplicated recursion, capped at 100 bots. It discovers
the complete lock set first, locks bots in global ID order, then rejects new
ancestors found on a second graph read. All reachable owners must be the
creator, with no other human holding Can use. Private same-creator cycles
remain private. An installed Slack app with channel destinations or broader
or unknown sender policy blocks automatic access; owner-only DMs under People
with access remain private. Channel readers count even when senders are
restricted. Bot automation definitions already prohibit external event
triggers and Slack destinations. Adding another source must extend this
audience proof before that source is eligible for automatic grants.

`BotPrivatePeers` owns the intent/application transaction and validates the
continuation's original input, committed transition, authority/instructions
digests and inherited allowance. It calls the existing `BotPeers` grant
implementation; it is not another agent loop, queue or approval executor.
The audit records the private-creator policy and does not claim a human
checked the audience confirmation box. Shared or foreign bots keep the
explicit confirmation paths. Peer grants create no human membership or
permission to change the recipient's settings.

This slice is available under the activated contract and has controlled
SDK/Temporal replay and PostgreSQL transaction/race coverage. Those checks do
not establish actual-app/live-provider release qualification.

Devin reviews `1796190914.286709` and `1796193066.275689` distinguish documented
behavior from recommendations about source confirmation and continuation.
The primary reference is
[Access and security](https://docs.devin.ai/work-with-devin/bots/access-and-security).
The output-function interface is documented in
[Pydantic AI output](https://ai.pydantic.dev/output/#output-functions).
Devin confirmed the effective-audience correction in reply to
`1796196028.287289`; treating Slack channel readers as audience is Moyai's
explicit policy, not a documented claim about Devin's internals.
Both the cross-owner proposal and private automatic path are implemented under
the activated contract. Their actual app/provider and release qualification
remain separate requirements.

Remote MCP elicitation is a separate protocol path. The configured client has
no elicitation or sampling callback and retains the SDK's immediate unsupported
response. Server-supplied annotations cannot identify an approved coordinator
operation or substitute for host-owned input and grant controls.

`bot_clarifications.py` implements the question-only lifetime selected by
`moyai-bot-clarifications-v1` for fresh shared-bot inputs. It retains the immutable
SDK deferred requests on the original Turn and uses an encrypted Event for
settling/pending/answered/cancelled state. Required questions release the
coordinator's session claim only after
result and computer-checkpoint settlement. Shared history records an explicit
pending-question receipt, never a fabricated human response; its conversation
identity and accumulated usage are preserved.

An answer reuses existing SDK validation and normal input admission with source
`answer`. It rechecks the original person, bot, resource ceiling and captured
source, keeps connector-budget lineage and child report access, and queues behind
any current turn. It has no deferred results and preparation loads current shared
history. The question and answer receipt commit together under existing admission
fences; duplicate requests return one receipt. Exact question cancellation cannot
stop another person's active turn. Signed Slack answer/stop controls reuse these
transitions and retain the original reply destination and signed message source.
Optional deadlines reuse the existing deadline dispatcher; expiry creates a system
input explicitly recording that no human answered.

Stop and Recycle retain closed question evidence and an explicit reason.
Recycling invalidates coordinator questions instead of adopting their old
authority into the replacement session. This is a Moyai policy reviewed with
Devin; the corresponding Devin behavior is undocumented. Managed children retain
their independent lifetime. Their exact-action decisions should survive a
coordinator recycle unless the child itself is cancelled or its authority is
revoked. `BotSession.closed_reason` records that distinction in the same
transaction as the existing Stop operation. Slack child controls and pending
decision delivery check that the old coordinator was explicitly recycled, has
the same bot/generation, and is no longer current. An explicit Stop before or
after Recycle retains Stop protection. A legacy null reason never grants the
Recycle exception; no transcript or timestamp heuristic infers it.

The session write lock serializes Stop and Recycle before the reason is chosen.
Bot configuration takes a shared identity read lock, preserving its fence against
identity revocation while allowing session foreign-key checks. An exclusive
identity lock otherwise deadlocks with a concurrent Stop that holds the session.

`bot_question_reads.py` projects the existing decision records into bounded,
requester-only web pages. Check the viewer before loading the immutable request;
revalidate original authority before offering answer/cancel controls. Closed
questions remain readable under current conversation-read permission, including
previous coordinator sessions, with an explicit reason. Cursors are sealed and
bound to viewer and session. The React surface reuses `PendingRequests`, generated
API types and the shared dialog controls. A stale answer refreshes the item;
permission loss clears protected content.

Needs-you reuses those projections; dismiss and snooze remain personal display
preferences and never answer, cancel or reopen an execution decision. Closed
decision state remains independent of those preferences. The work inventory
counts pending questions without replacing the current session's actual running
status. These additions need no new queue or table.

These web adapters and execution placement are part of the activated path, with
supplementary API, PostgreSQL, React and workflow/recovery coverage.
Legacy mixed questions/approvals/secure-input requests retain their existing
session claim. Activated coordinator runs cannot create that mixed deferred state
through the registered SDK tools. Activation does not qualify the remaining
release requirements.
SDK/Temporal/replay and PostgreSQL tests are supplementary; they do not promote
the actual-app/live-provider release gates. Older writers do not understand the
`answer` source or detached questions; protocol 28 requires their retirement
before the activated code owns admission and execution.

### Typed account consent and removal

[`BotConnectionDecisions`](../native/src/moyai/bot_connection_decisions.py)
implements `bot_connection_request` as a typed Pydantic AI output tool. It records
an account-grant or exact grant-removal intent and ends the SDK run normally.
The coordinator remains available while a person decides. This is configuration
consent; an external action needing approval still belongs to a managed child.

For a grant, only the original verified individual can select an exact account
they own and acknowledge the bot's audience. Can use is sufficient; neither
Can configure nor Can share lets someone consent for another giver. The bot
creator/payer is not substituted for the requester. A verified Slack sender can
review their request without web bot membership. A private creator bot may
select one unambiguous matching creator account only after the existing
effective-audience proof succeeds. Active grants cannot be silently replaced.

The encrypted Event holds the typed decision; `BotSecretRequestIndex` is the
existing routing projection, filtered by connection Event kinds. The existing
`BotConfigurationDispatch` waits for accepted source completion and settled
work, then `BotResources` commits the grant with a fresh `connection_grant`
input and transition receipt. Source fences, account revisions, consent,
authority and expiry are checked after waits. Failure rolls the transaction
back; retries cannot duplicate the grant or input.

The fresh input preserves the original actor, payer, source/Slack route and
connector-budget lineage while reading current shared conversation history.
It does not broaden an old run or approve an external write. Removal uses the
same canonical revoke operation as settings: the giver, Can configure or
Can share may revoke an exact grant. It does not wait for live children or
unresolved effects and queues no continuation. A giver can withdraw through
Personal access after losing bot membership.

The [account-consent contract](bot-account-consent.md) details permissions,
nonreplacement, expiry and revocation. UI routes use Pydantic → OpenAPI →
generated hey-api calls and the shared grant permission/removal controls.
No new engine, ledger, schema version, credential store or provider dispatch
path is introduced.

### Personal secrets use the existing credential broker

Secret access belongs to bot administration and authority. `BotSecretGrants`
owns giver consent, revocation, capture and live resolution over the canonical
vault. `ProductCredentialExecution` remains the only materialization path. The
v64 `moyai_bot_secret_grants` table contains references and audit metadata only;
it never copies encrypted or plaintext values.

Giving a personal resource is distinct from configuring a bot-owned key.
The explicit domain operation accepts a bot member giving their own eligible
personal key; Can configure never permits giving somebody else's key. Can share
may revoke, and the original giver may revoke even after losing bot membership.
The full personal-grant inventory requires Can share; a giver's own inventory
shows only what that person gave.
Writes keep the existing canonical-writer → actor → bot ordering and commit
the bot authority revision, reference and audit in one transaction. Regrant
advances the reference revision and cannot revive an old input.

The reference follows one persistent generic key from the same giver. Its
fingerprint binds canonical ID, owner, name, provider, format, environment
mapping, scope and lifetime; the reviewed value revision is audit metadata.
Routine value rotation keeps the grant usable. Every command handle still
pins the canonical value revision, so an old handle fails and a newly requested
handle is necessary before using the rotated value. Deletion/recreation,
identity or policy changes need a new grant. Revocation, expiry and loss of the
giver's live identity or source authority deny use before materialization.
Existing provider-only, AWS SSO, personal Slack and session-lifetime restrictions
remain enforced. Slack use additionally needs explicit audience consent.

Admission captures secret grant IDs/revisions alongside connected accounts
and peers. Children and resumes inherit that ceiling. Promise wakes reuse and
compare their original references rather than acquiring later grants. Missing
brokers fail closed when a captured reference is present. Empty secret sets
preserve historical context hashes. Transition receipt digests use the original
sealed binding bytes and separately validate decoded authority, so adding an
optional field does not invalidate older receipts.

`BotSecretRequests` now owns request, review, decision and application over this
grant module. The `bot_secret_request_access` Pydantic AI output tool records one
intent and ends its SDK step normally. It does not wait on a deferred secure
form. The encrypted existing Event owns intent, consent and transition state;
v65 `moyai_bot_secret_requests` is only a routing/dispatch projection containing
Event ID, bot ID, original requester ID and active state. Requests expire after
seven days, with at most eight per original input and fifty active per bot.

A shared bot asks the original individual requester to select their own exact
key/revision and acknowledge the bot's audience, including Slack when required.
Can configure cannot supply that person's consent. For a creator-private bot,
the existing `private_bots` proof checks the full incoming human audience. One
unambiguous matching creator key can be selected automatically under a separate
private-creator policy. Missing, ambiguous or truncated catalogs leave a pending
request. Ownership alone does not prove privacy; an enabled Slack channel or
shared incoming peer prevents automatic acquisition.

Application rechecks the original identity, saved authority, lifecycle, private
audience where applicable, bot revision and exact selected resource. It waits
for accepted source completion and settled bot work, then atomically records the
grant, new attributed input and transition receipt. `BotExecution` owns shared
continuation capture, system attribution, live-work lookup and saved-byte
verification for both private-peer and secret grants. Domains retain their own
consent, resource selection and source restrictions. The fresh input preserves
the original human and connector-budget lineage, and retains Slack provenance.
It never expands the old SDK scope.

One `BotConfigurationDispatch` bounded scan visits private-peer, personal-secret,
bot-owned-secret and account-decision projections in Event ID order. It advances
its cursor before awaiting a domain operation, so a worker deadline cannot
repeatedly starve later requests.
It supplies no permission policy, model loop, queue or scheduler. The existing
worker and Temporal admission still own execution. Stop/Recycle cancels active
requests through the existing configuration lifecycle. Bot deletion uses that
same cancellation path and revokes account/secret references together; it does
not delete the giver's personal keys from the canonical vault.

Typed routes and generated client calls expose requester-only review and exact
decisions, Can-share grant inventory, and a paginated giver inventory/revocation
surface that remains usable after bot membership loss. The Personal access
page and coordinator cards use the existing read/write hooks and shared Radix
controls. Stale selections disable submission; permission loss clears protected
state; writes are never automatically retried. Standalone installations do not
offer canonical personal-access sharing. Payloads contain metadata only.

Pending Slack requests now attach a host-authored review card to the existing
source reply. The exact-request link reuses the requester-only API and consent
dialog; it reveals no personal catalog in Slack and makes no write when opened.
Navigation clicks use signed, installation-bound acknowledgment through shared
Slack parsing and presentation helpers. They create no inbox item, agent turn
or approval. Delivery remains in the existing outbox and source-authority policy.

These personal-access and bot-owned chat paths are available under the activated
contract. Slack-origin authority, consent and navigation have supplementary
coverage. The final live account-consent and legacy-upgrade checks passed as
recorded in the audit. Account consent does not qualify personal-secret value
handling or bot-owned secret changes. Live Slack activation remains unqualified.
Browser fixtures and controlled SDK responses do not establish actual-app,
live-provider or complete Devin parity.

Devin reply `1796200292.731689` supports the Can-use giver distinction. Secret
rotation behavior is undocumented; following the same key is an explicit Moyai
design decision consistent with the existing broker's revision-bound handles.
The references are [Devin access and security](https://docs.devin.ai/work-with-devin/bots/access-and-security)
and [connections and secrets](https://docs.devin.ai/work-with-devin/bots/connections#secrets).
Centralized secret handling, least privilege, audit and revocation follow
[OWASP secrets management guidance](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html).
These references support individual choices; they are not a certification of
the entire architecture or evidence that release acceptance gates passed.

### Bot-owned secret requests

The activated chat operation and secure decision surface use `BotSecrets` and
the canonical credential broker. Canonical SQL, browser and SDK policy checks
remain supplementary to final actual-app and live-provider qualification.

The authority differs from personal access: a current Can-configure member may
change a bot-owned key, while only the original giver can consent to sharing
that person's personal key. A Can-use requester may propose a bot-owned change
without acquiring configuration permission. Review must authenticate a current
configurer before returning the proposal or bot secret inventory. The requester
identity remains the source of subsequent work; the editor's identity belongs
only to the administrative decision and audit.

The model-facing operation carries an action, a key identifier, and a reason,
never a value. Create and replace collect the value through the existing secure
HTTP route policy and shared secret form controls. Delete needs no value.
Secret values must not be copied into Event content, tool arguments, Slack,
continuation text, or audit details. Do not parse a pasted chat value as a save.
Private-bot automation requires the existing full incoming-audience proof and
current configuration authority, not just matching the creator's ID.

`bot_secret_change` uses the SDK output-tool contract. `BotSecretChanges`
records, reviews and applies the typed domain decision; `bot_secret_intents.py`
shares original-source validation and the existing per-input/per-bot bounds with
personal-access requests. Private automatic removal waits for settled work and
rechecks privacy before calling the same canonical mutation as Secrets settings.
Create/replace always collect a value through the secure form. Can-configure
review is available in coordinator chat, Secrets settings and an exact-request
page; a Slack result uses the existing outbox to link to that page.

Reuse the existing pieces with these responsibilities:

| Existing module | Responsibility for this slice |
| --- | --- |
| `BotSecrets` | One implementation of create/replace/remove validation, canonical vault writes, revision checks, retry identity and editor audit, usable inside the decision transaction as well as settings |
| `SecretRoute` and generated API client | Secure typed input, existing authentication/CSRF and value-free validation errors |
| SDK `ToolOutput` | Record the metadata-only intent and release the coordinator normally |
| Encrypted `Event` | Typed request, decision, committed mutation result and separate continuation outcome |
| `BotSecretRequestIndex` | Reuse its bot/requester/Event/active projection, with explicit Event-kind filters at personal-list, lookup and dispatch paths |
| `BotConfigurationDispatch` | Bounded dispatch of accepted metadata-only work after the source and bot work settle |
| `BotExecution` | Original-requester/source/budget-preserving fresh admission and saved-transition verification |
| Existing Slack outbox and web controls | Exact-request navigation and current authenticated review; opening a link never grants authority |

No second vault, credential queue, polling loop, scheduler, or managed-child
lifecycle is needed. Reusing the index must not make a bot-owned proposal visible
through requester-only personal-access endpoints or send it to the personal
grant parser. Reuse shared transaction machinery while retaining the two
domains' distinct authority policies.

The value write, both audits and committed decision result must share one
database transaction. The dispatcher must never write the value again: it sees
only the committed metadata. A retry observes that result; it cannot replay a
replace/delete against a newer revision. Admission may happen later when work
settles. Its receipt and the continuation outcome commit together, preserving
the original requester, Slack provenance and input budget without expanding an
existing SDK scope.

Source lifecycle is explicit. A pending coordinator proposal becomes stale on
Stop, Recycle, expiry or lost authority. The existing source Session fence orders
submission against Stop/Recycle; retain the established canonical-writer,
identity, Bot and Session lock ordering rather than add an independent lock.
If closure wins, reject the chat-form submission without storing a value and
offer the ordinary Secrets settings path. If the mutation committed first,
retain its successful result and audit even when closure suppresses the later
continuation. Never relabel a completed administrative action as cancelled.

Cancellation locks Events before their routing projections, matching settlement
order, and excludes historical completed saves from that scan. A saved
`queued` outcome records successful admission; the native Turn remains the sole
owner of current execution status.

Recycle preserves independent managed children and their exact-action decisions.
This first operation belongs to an original coordinator input and must neither
invent a surviving child nor resume the closed coordinator. Any later task-linked
resume must use the existing child record and decision machinery. Bot-owned keys
already follow live bot ownership: replacement/removal invalidates old handles
before further materialization or dispatch, while already-dispatched commands
may finish. The chat operation preserves that existing broker behavior.

Qualification must cover both Stop/submit orderings, Recycle with an independent
child, duplicate submit/dispatch, revision changes, configurer revocation,
requester/editor separation, shared-audience review, no value leakage, and
unchanged source/budget attribution. Actual-app/model/provider proof remains a
separate release requirement.

The new `secret_change` input retains original human attribution through
`BotExecution.continue_after_configuration` and the existing lineage checks.
Older workers do not understand this input kind. The protocol-28 retirement and
rollback requirements cover it alongside `answer`, `peer_connect`,
`secret_grant` and `connection_grant`; additive schema compatibility alone does
not qualify that rollout. This slice adds no schema version or dependency.

Devin replies `1796278608.160819` and `1796279504.198799` describe the documented
private-bot chat capability and shared-bot approval requirement, and confirm that
the documentation does not specify value entry, Stop/Recycle or automatic
continuation. The source and lifecycle policy above is a Moyai design decision,
not a claim of observed Devin behavior.

### Admission, execution and waiting capacity

Preserve SQL session claims and per-session serialization. Add one transactional
bot-level workload policy covering durable ingress, queued roots, legacy Slack
root sessions, runnable children and generated wakes. Bound work before it piles
up in a separate inbox in front of the bounded execution queue.

Differentiate pending admission, runnable work and waiting work. A parent waiting
for children or approval releases execution capacity after its wait is persisted
and reacquires it before doing work. It still counts toward outstanding work.
Depth-separated execution reservations are insufficient: they avoid some
dependency deadlocks but let waiting parents starve unrelated inputs and siblings.
Depth quotas may provide fairness, but they are not the liveness mechanism.
Retain the existing delegation depth limit and define a sibling limit. Numeric
limits must be explicit configuration and load-tested before release. Bound
each sender/source's share so one sender or schedule cannot monopolize a bot.

Child admission at capacity returns a typed deferred/refused receipt. A deferred
receipt must refer to persisted bounded work and its retry wake; it must not
invite a model retry loop or claim a child exists before admission. Capacity
reconciliation follows existing SQL claims and terminal/cancel/archive state.
No database lock remains held while waiting or doing provider I/O.

Human inputs receive an idempotent busy/deferred receipt instead of disappearing.
Generated occurrences coalesce only when their persisted definition allows it.
A due time means eligible for admission, not guaranteed model completion. Record
due/admitted/completed times, expose queue delay, and apply explicit expiry,
overlap and catch-up policy. Durable infrastructure retries are distinct from
asking the model again or repeating a provider write.

Slack Events acknowledgement is a transport receipt, not task completion.
Normal per-bot saturation should persist an overload disposition, acknowledge
the event, and arrange a visible, coalesced busy notice through the bot's existing
delivery ownership. Reserve bounded control/notice capacity separately from
model work; do not invent a human identity or turn an overload receipt into
execution authority before verifying the sender. Do not merely acknowledge and
drop full-inbox inputs, or move the unbounded backlog into a notification queue.
Slack retries and its event-subscription failure policy make routine non-2xx
responses a poor per-bot overload mechanism. A true application-wide failure to
persist a receipt is a separate transport-failure case; it cannot claim acceptance.

## Slack audience and output

An authorized sender is not the complete audience for a channel reply. Before a
shared bot can publish to a channel, a configuring human explicitly accepts that
its shared context can reach that destination's current and future readers. This
does not grant those readers web access or sender permission. A one-time list of
channel members does not guarantee future confidentiality.

Persist acceptance against bot, installation generation, channel and policy
revision using existing configuration/audit mechanisms. Check it at admission
and immediately before every output path: reply, progress, approval/status,
proactive notification and multipart continuation. Destination removal fences
queued sends but cannot retract prior messages. Existing destinations require an
explicit transition; do not silently grandfather them. Shared bots without an
accepted channel destination are DM-only. Retain restrictions on unsupported
guest/external/shared cases.

The channel acceptance implementation uses the existing encrypted
`BotChange(action="slack_channels")` audit. Policy `shared-context-v1` binds its
configuration revision to the installation ID, generation and selected channels.
The UI requires a configuring human's acknowledgement of current and future
readers. Signed inbox envelopes, admitted source authority and reply/outbound
destinations retain that revision; no later reacceptance upgrades an older
envelope or queued message. List-only historical audits and missing acceptance
are insufficient for shared context. DMs retain their existing verified
individual checks; legacy isolated channels retain their existing policy.
Current provider channel state is checked before each send, including multipart
continuations. Configuration joins and message posts run outside the bot
transaction; the final authority check/claim commits before dispatch and a late
receipt is retained even after revocation.

This branch does not implement scheduled Slack notification bindings. Existing
schedules may invoke explicit bot-message tools under their captured authority,
but schedule results are not automatically broadcast. Any future persisted
notification binding must retain its original destination acceptance and refuse
to adopt a later revision at firing.

Classified Slack account grants are read-only for bots. The legacy organization
sender and requester-identity tools are unavailable to bot execution; explicit
messages use the per-bot outbox. The sender is the bot, while `me` as a recipient
means the original requester, never the account giver. Sending as a person would
require a separate opt-in and request-bound authority; holding an account grant
does not provide that authority. This is an agreed pilot boundary, not documented
Devin feature parity. Generic MCP sources require reviewed tool/scoping policies;
their provider identity cannot be inferred from arbitrary tool names.

## Implementation and release sequence

1. Replace the stale canonical contract and reconcile specialized documents.
   Keep a versioned capability/evidence registry and finite release gates.
2. Consolidate connectors and effects: source isolation, error/retry semantics,
   dispatch safety, partial outcomes and visible uncertainty resolution.
3. Give the bot coordinator its event-driven lifetime, then finish transactional
   admission/wait capacity, destination acceptance, lateness and operational signals.
   Steps 2 and 3 are both release prerequisites and share an integration target.
4. Qualify a pinned release: commit/tree/image, schema, worker execution protocol
   and operator revision. Qualify the actual maintenance/restore procedure and
   release smoke, then make the production rollout decision.

Schema expandability alone does not qualify mixed application writers. Older
API versions replace effect resolution evidence, so they must not serve review
writes after new connector receipts become active. Qualify the API/coordinator/
worker version boundary under the existing drain and release procedure; replay
compatibility by itself does not establish mixed-version write safety.
Older Slack dispatchers also lack destination-consent enforcement; they must be
drained before channel acceptance is enabled. Qualify retained legacy messages,
inboxes and workflow authority under the new readers without broadening them.
Historical writable Slack bot grants resolve to read-only access; old captured
scopes therefore require new admission. The original account grant remains
unchanged outside bots.
Older application readers do not understand the new `agent` input source and
bot child-event kinds. Drain them before enabling this coordinator patch; being
able to replay older workflows does not make new event admission safe on an old
worker. This boundary still needs mixed-writer release qualification.
Schema v61 adds the queryable child progress slot without backfilling policies
for old watches. Older event writers do not honor that slot; they must also be
drained before progress coalescing is enabled. The frozen expansion and offline
migration must agree, and the complete schema suite must pass before push.

Schema v62 adds the nullable bot-session closure reason. Old rows remain null;
they are never retrospectively classified as recycled. Its frozen online
expansion must match the offline schema and preserve earlier receipts. Older
Stop writers do not update this reason and therefore must be drained before
the Recycle exception is used. Additive schema compatibility does not qualify
mixed Stop/Recycle writers.

Changes to durable operation order or payload meaning follow existing Temporal
patch/version discipline. Replay old and new histories without provider I/O.
Reuse settings, revisions, audits, input records and effect/delivery tables. A
small additive schema change is appropriate where an invariant cannot otherwise
be persisted transactionally; avoiding migrations is not a reason to weaken it.

Use existing tracing/reporting for queue depth/age, due-to-admitted delay,
provider failure category, retry attempts/elapsed time, unresolved effect age,
suppressed delivery and spending-threshold rejection. An unavailable evaluation
gateway is a failed prerequisite, not a passing model-quality evaluation.

## Finite acceptance families

| ID | Required proof |
| --- | --- |
| A01 | Multiple private bots, cross-bot denial, legacy/new policy and lifecycle |
| A02 | Distinct membership/grants/sender/readership policy and revoked destinations |
| A03 | Durable knowledge/tasks/promises, provenance and original attribution after restart |
| A04 | Mixed healthy/offline MCP and native sources, bounded discovery, recovery and schema changes |
| A05 | Provider error categories, bounded SDK/Temporal/model retries and fatal local failures |
| A06 | Revocation while queued, awaiting approval, before dispatch and during a request |
| A07 | Duplicate input/occurrence, lost acknowledgement, redelivery and old/new history replay |
| A08 | Known-unsent/confirmed/partial/unknown effects, HTTP408, sibling writes and uncertainty resolution |
| A09 | Natural due/late/expired wakes, restart, retirement and real external delivery receipts |
| A10 | Responsive coordinator during child work, no idle model polling, attributed completion inputs, bounded ingress/roots/children, persisted wait/resume capacity, fairness and spending overshoot semantics |
| A11 | Enabled PR/Calendar/customer/staff workflows using real separately scoped providers |
| A12 | Pinned release, actual model-quality evaluation, migration/restore, operations and smoke |

Record pass, fail, partial, blocked or pending with exact revision/provider and
evidence. Passing one adapter does not qualify another. Use actual baseline/final
Moyai deployments and real model/provider calls for E2E; safe data is sufficient.
Controlled local transport faults and fixtures are separate supplementary proof.
Retain historical failed evidence and clean up owned test resources.

A qualified pilot and full Devin feature parity are different milestones. Bot
provider-event automations are currently unsupported; Slack message ingress and
scheduled/promise wakes are separate supported mechanisms. Calendar meeting
writes, private-provider workflows and partner-only managed Slack provisioning
must be separately implemented or qualified before advertising parity.

## Module references and primary sources

- [Shared knowledge](bot-shared-memory.md) and [coordinator](bot-shared-coordinator.md)
- [Slack installation](moyai-bot-slack.md), [senders](bot-slack-sender-policy.md), and [messages](bot-slack-messages.md)
- [Promises](bot-promises.md), [automations](bot-automation-policy.md), and [usage](bot-model-usage.md)
- [Memory files](bot-memory-files.md), [task assignees](bot-task-assignees.md), and [deletion](bot-deletion.md)
- [Account consent](bot-account-consent.md), [secrets](bot-secrets.md), and [peer requests](bot-peer-requests.md)
- [Temporal retries](https://docs.temporal.io/encyclopedia/retry-policies)
- [PostgreSQL row locks and deadlocks](https://www.postgresql.org/docs/18/explicit-locking.html#LOCKING-ROWS)
- [Pydantic AI toolsets](https://ai.pydantic.dev/toolsets/) and [Temporal integration](https://ai.pydantic.dev/durable_execution/temporal/)
- [MCP tools and annotations](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
- [Slack Events API](https://docs.slack.dev/apis/events-api/)
- [Devin Bots](https://docs.devin.ai/work-with-devin/bots) and [managed sessions](https://docs.devin.ai/work-with-devin/advanced-capabilities#managed-devins)
- [Transactional outbox](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html)
