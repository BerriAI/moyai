# Bot account consent and removal

Fresh shared-bot inputs can request access to an existing connected account or
propose removing an exact bot grant. `bot_connection_request` is a typed SDK
output tool: recording the intent ends that SDK run normally so other senders
can continue using the coordinator. It never accepts credentials or executes a
provider action. External actions needing approval still run in managed children.

This path is selected by `moyai-bot-clarifications-v1`. Old histories, SDK
approval continuations and restored checkpoints retain their original decision
mode. See [activation and compatibility](moyai-bots-design.md#activation-and-compatibility).

## Exact giver and review roles

| Operation | Eligible person and checks |
| --- | --- |
| Request account access | An admitted original human on an eligible shared coordinator; the model supplies a supported account kind, reason and optional exact connection ID. |
| Consent to a grant | Only that verified individual chooses an exact account they own, its revision, permissions and audience acknowledgment. Can use is sufficient; an administrator cannot give another person's consent. |
| Private creator selection | The existing effective-audience proof must succeed, and the complete bounded catalog must contain one matching owned account. Shared/foreign audience or ambiguous/truncated choices leave human review pending. |
| Remove a grant | The giver, Can configure or Can share confirms the exact grant and revision. Removal through the chat card also checks the source and current bot revision. |
| Withdraw after membership loss | The giver uses the global Personal access inventory and canonical revoke route; continued bot membership is not required. |

The requester, bot creator/payer and administrative reviewer remain separate.
For canonical Slack ingress the verified individual owns consent; the wire
Slack sender remains source provenance, not a substitute account owner. A
source-only Slack user can review their own exact request without web bot
membership. The bot creator cannot inspect that person's pending grant card or
choose from their accounts.

Consent includes read/write restrictions, write approval policy, permitted
tools and whether the account may be used from Slack. It cannot weaken existing
connection policy. Slack account grants provide reads; bot-authored Slack sends
use the bot's own app and existing outbox. Sharing access does not make saved
results private within the bot's shared conversation.

An active grant is never silently replaced, even by its current giver.
Replacement requires explicit removal and a new grant through the existing
permissions and revision checks. Chat consent does not mutate the source
account or lend the giver's identity to a provider action.

## Existing transaction and continuation path

[`BotConnectionDecisions`](../native/src/moyai/bot_connection_decisions.py)
stores a typed encrypted Event. `BotSecretRequestIndex` is reused only for
Event ID, bot, requester and active routing, with explicit connection Event-kind
filters. The existing shared configuration bounds apply: eight indexed requests
per original input, fifty active per bot, one immutable intent per SDK turn and
seven-day expiry. These are application policy, not SDK requirements.

Explicit consent changes the record from `pending` to `ready`; it grants
nothing yet. Private creator selection can create a `ready` record directly.
`BotConfigurationDispatch` waits for accepted source completion and for live
bot work/unresolved effects to settle. Its domain callback rechecks original
identity, source authority, lifecycle, bot/account revisions, selected ownership,
effective audience where applicable, and expiry after lock waits.

`BotResources._give_in` commits the grant in the same transaction as a fresh
`connection_grant` input and saved transition receipt. Failed admission or expiry
rolls them back together. The continuation preserves the original actor, payer,
source/Slack route and connector-budget lineage. Preparation reads current
shared history and new authority; the old SDK scope and saved authority are
unchanged. The host continuation is recorded as system attribution, not newly
authored human text. Duplicate dispatch cannot add another grant or input.

Confirmed removal calls `BotResources._revoke_in` in the decision transaction
after the source output is accepted. It does not wait for children or unsettled
effects and queues no continuation. Current-authority checks prevent further
unauthorized dispatch; already-sent operations may finish and saved knowledge
remains. Stop/Recycle invalidates active intents through the existing source
Session fence and cancellation path. Expired or revoked requests cannot acquire
new authority; transient authority-service failures remain retryable.

Read review uses shared requester identity fences. Mutation and admission take
the existing writer fences where needed. Reviews on independent bots therefore
need not serialize through a global requester write. Inaccessible removal cards
are omitted from paginated listing without hiding another eligible card or
restarting its cursor; service failures are not treated as missing permission.

There is no new decision engine, ledger, schema version, scheduler or credential store.
`BotResources` retains provider grant resolution and policy narrowing; the
existing broker and tool execution paths retain credential materialization and
dispatch checks. Account choices and Event/continuation payloads contain metadata,
not tokens or secret values.

## Typed web and Slack surfaces

Requester cards appear in coordinator chat, Personal access and the exact
`#bots/connection-decisions?request=<id>` page. Shared grant-permission and
removal controls are also used by settings. Pydantic request/response models
flow through OpenAPI to generated hey-api types and SDK functions; the UI does
not hand-write account decision payload types or bypass authenticated transport.

The existing Slack result can carry an exact-review link. It contains no
personal account catalog or credentials. The link is navigation, not approval:
opening it makes no grant, and the destination authenticates the reviewer.
Changing identity, request/account revision or permissions invalidates the old
selection. Account removal and account consent never approve a provider write.

## Verification and release boundary

The activated SDK/Temporal test passed through request → finished output →
human consent → existing dispatcher → current-history continuation and replay
of all three histories. It verifies original attribution, unchanged old
authority, no duplicate grant/input/effect and denial of an approval-required
coordinator write. The Slack test file passed all three cases, including real
canonical identity mapping and revocation before application. Those tests use
controlled model/Slack fixtures and are supplementary.

Final live account proof passed through the actual application on frozen runtime
commit `6ca6fa03f6446997de168299f668c7297833f7d2`, tree
`79c5a99b71fa46709cec345fa0f5a739cd31c679`, with model `openai/gpt-6-astra`.
The original Can-use requester, distinct from the bot creator/payer, consented
to their own exact connection. The fresh continuation made exactly one real
tool call to `https://docs.mcp.cloudflare.com/mcp`, using public read-only
documentation without an account token. After the giver's bot membership was
removed, the giver revoked the grant through the real UI. The final assertions
confirm an empty giver inventory and a revoked bot grant. The run is recorded
in `outputs/bots-account-final-acceptance.json` in the PR evidence bundle.

The detached-question/current-history and legacy approval-upgrade live proofs
also passed. The [audit evidence status](bots-architecture-audit.md#activation-and-evidence-status)
records their revisions, artifacts and runtime source equivalence for this
documentation-only follow-up. The completed 22-second account recording,
`outputs/bots-account-final.webm`, was encoded and fully decoded. It uses genuine
sequential captures from the actual app with idle waits shortened, rather than
continuous real-time video. All four final account assertions passed.

Live Slack activation, actual GitHub creation and analytics proof, and production
cutover/rollback remain unqualified. Protocol 28 still requires coordinated
retirement under the [deployment contract](pydantic-deployment.md); local proof
does not certify production rollout or full parity.

Implementation references:

- [Typed contracts](../native/src/moyai/bot_connection_contracts.py), [SDK tools](../native/src/moyai/bot_connection_tools.py) and [routes](../native/src/moyai/bot_connection_routes.py).
- [Canonical grants/revocation](../native/src/moyai/bot_resources.py), [source/cancellation helpers](../native/src/moyai/bot_configuration_proposals.py) and [configuration dispatch](../native/src/moyai/bot_configuration_dispatch.py).
- [Activated Temporal qualification](../native/tests/test_bot_connection_decisions_temporal.py), [canonical Slack qualification](../native/tests/test_bot_connection_decisions_slack.py) and [PostgreSQL lock regressions](../native/tests/test_product_bot_connection_decisions.py).
