**Bots architecture audit**

This documents the audited Bots architecture, the fixes and their remaining
boundaries. It supplements [the product design](moyai-bots-design.md).
Release qualification is separate from this audit. Revision-specific results,
recordings and screenshots belong in the PR evidence bundle.

**Audited scope**

| Slice | Coverage |
| --- | --- |
| Connectors | 99 files covering canonical/provider/MCP dispatch, cancellation, source budgets, effects, receipts and reconciliation; 13 findings. |
| Authority | 20 substantially read modules, 19 selected call paths and nine selected test files covering execution authority, private peers, consent, secrets, credential brokering, lock ordering and lineage. |
| Lifecycle | 75 files at recorded review depths covering coordinator/children, Stop/Recycle, event dispatch, questions, promises, schedules, Slack provenance and memory. |
| UI/API | All 33 Bots UI files, adjacent main/effect-review integration, browser fixtures and generated contracts: 98 coverage entries and 99 route/response/SDK matches. |

Counts overlap and describe audit coverage. The UI/API comparison checked 199
model property sets: 197 direct matches, one computed field and one private
attribute. Static agreement does not establish runtime authorization or execution.
The four `bots-full-audit-{connectors,authority,lifecycle,ui}.json` reports retain
file inventories, ranked findings, triggers, dispositions and regression requirements.

**Fixes and module boundaries**

| Area | Implemented behavior |
| --- | --- |
| Connector dispatch | Cancellation and deadline checks prevent later physical dispatch; acknowledged completion and multipart progress survive cancellation, revocation and MCP teardown. Existing `ConnectorEffect` owns durable evidence. |
| Provider failures | Shared typed classification covers MCP completion, routed GitHub and preflight context; GitHub rate-limit 403 retains retry timing. Authority, cancellation, programming errors and `ConnectionDefinitionChanged` retain distinct handling. |
| Authority and consent | Durable-operation refusals use typed results translated through existing tool wrappers. Peer admission takes actor fences before bot locks; metadata reads reuse canonical identity checks; secret application refreshes locked data and rechecks expiry after waits. |
| Lifecycle | Persisted Stop fencing covers delayed/recycled coordinator inputs while independent children retain their lifetime. `EventDispatch` freezes a finite scan boundary, advances before awaiting and isolates item failures. |
| Input provenance | Shared verified ancestry supplies recycled Slack controls/publication and promise wake context. Child evidence does not become fresh human authority. |
| UI state | Existing polling rejects obsolete responses after scope or permission changes. Automation drafts retain their starting revision and require explicit reload after conflict. Secret dialogs restore the exact opener through Radix, with Add secret as the deletion fallback. |
| Effect review UI | A completed review is tied to its receipt version, allowing renewed review when evidence changes. Restricted-chat viewer access disables mutation through the existing conversation capability while keeping evidence inspectable. |
| Activated coordinator | Fresh shared inputs select `moyai-bot-clarifications-v1`; required questions release the coordinator after settlement. Legacy SDK decisions and restored checkpoints preserve their originating mode. |
| Account consent/removal | Typed Event records and the existing index/dispatcher call `BotResources`; exact giver consent commits a grant and fresh attributed input. Confirmed removal calls canonical revocation without a continuation. |
| Peer answers and expiry | Source-only humans can discover detached peer questions and follow verified answer ancestry. Schedule and account decisions recheck expiry after fence waits; live source/target revocation still denies access. |

Late partial acknowledgements after human review move the effect to
`review_required`. The shared `unsettled_effect()` predicate includes both
`pending` and `review_required`, so admission, dispatch and affected readers agree
that the action remains unresolved. A newer reservation cannot bypass this gate.
[Connector effects](../native/src/moyai/connector_effects.py) merge acknowledged
parts monotonically and retain previous receipts and the original human review.
[Reconciliation](../native/src/moyai/effect_reconciliation.py) checks the current
receipt version and archives prior reviews; claims, late evidence and review
serialize on session/effect locks. Confirmed completion retains its evidence and
review history and must not dispatch the operation again.

Main's frozen chat-sharing v59 is preserved in both `product_schema.MIGRATIONS`
and `native_online_schema.EXPANSIONS`; Bots extensions follow as v60–v66.
Effect inspection retains viewer access plus requester/bot eligibility checks;
recording an outcome additionally requires contributor access, rechecked after
locking. Product sharing resolves an exact active canonical account ID before
trying sign-in email through `ProductIdentityAdapter.individual_recipient`.
Entra's no-email-alias rule, the `member_lookup="email"` contract and standalone
existing-member ID-edit restriction remain intact; display uses email or account ID.

**Established mechanisms and necessary product policy**

The implementation reuses Pydantic AI toolsets/capabilities, Temporal activities
and converters, Python cancellation, HTTPX and provider SDKs. Shared helpers own
result encoding, bounded event scans and verified ancestry. React uses existing
polling/auth hooks and Radix/shadcn controls. Pydantic → OpenAPI → generated hey-api
remains the request/response contract, using the existing authenticated transport.

Product policy owns requester/editor/payer separation, exact consent, current
authority and credential revision ceilings, source-budget lineage, uncertain-write
fences and Stop/Recycle semantics. Encrypted Event outboxes, input receipts and
durable progress coalescing support delivery across finished runs and restarts.
Canonical automation operations own schedule mutation; provider evidence owns
external completion. Temporal retries alone cannot establish provider outcomes.

## Activation and evidence status

As of December 3, 2026, fresh shared-bot inputs use the activated clarification
and typed configuration paths. `RunScope.bot_clarifications=False` remains the
older-payload default, not a global off switch. `TurnWorkflow` records
`moyai-bot-clarifications-v1`; histories without it retain legacy behavior.
SDK approval continuations inherit the originating preparation and restored
checkpoints retain their saved mode, including `False`. Approval-requiring
external actions stay in managed children.

Typed schedules, peer proposals/private connection intents, personal-secret
access, bot-owned secret changes and account consent/removal retain separate
authority rules. Account consent binds the original verified giver to an exact
owned account; Can configure or Can share cannot consent for that giver.
`BotResources` remains the canonical grant/revoke module. Encrypted Event records,
the existing routing index and `BotConfigurationDispatch` provide persistence
and dispatch, followed by fresh attributed input where the domain permits it.
Pydantic → OpenAPI → generated hey-api and shared permission/removal controls
remain the UI contract. No new approval engine, effect ledger or credential path
is introduced. See [account consent](bot-account-consent.md).

Final local live proof ran on commit
`6ca6fa03f6446997de168299f668c7297833f7d2`, tree
`79c5a99b71fa46709cec345fa0f5a739cd31c679`, using the actual Moyai application and
configured model `openai/gpt-6-astra`. The baseline was
`a4706769ce75574b4c96e66cda1cd0d87d597867`, tree
`edc0c27afe6d271658ccfa28c356cdac6cbfc510`.

| Evidence | Final observed result |
| --- | --- |
| Baseline shared question | The ordinary question held the active session. A second authenticated sender's input was accepted but remained queued until the first person answered. |
| Final detached question and current history | The second sender completed while the first question remained pending. The subsequent answer incorporated `CURRENT_OTHER_SENDER_742`; the transcript displayed the human-readable answer `Launch color: Blue`. |
| Final account consent with a real provider | The original Can-use requester, distinct from the bot creator/payer, consented to their own exact account. The fresh continuation made exactly one tool call to the public Cloudflare documentation MCP. The giver then lost bot membership and revoked the grant through the real UI. |
| Legacy approval across role replacement | A real pending baseline approval survived replacement of all runtime roles with `6ca6fa03`. Actual Allow/Continue completed; exactly one peer request remained `pending` at revision `1`, without contacting the target bot. |
| Activated account SDK/Temporal workflow | Supplementary: 1 focused test passed; request output ends the run, another sender updates shared history, consent dispatches one fresh attributed input, and all three histories replay without additional model/tool calls. |
| Account Slack adapter and canonical giver mapping | Supplementary: 3 focused tests passed, including a verified Slack sender mapped to a distinct individual, source-only consent and revoked-source denial. Uses controlled Slack SDK/model fixtures. |
| Live Slack activation | Unqualified. Adapter fixtures do not establish live Slack behavior. |
| Actual GitHub creation and analytics proof | Unqualified. The public Cloudflare MCP read does not establish these workflows. |
| Production cutover, rollback and full parity | Unqualified. Local role replacement does not certify production operations or all acceptance families. |

The PR evidence bundle records these runs in
`outputs/bots-decisions-before-acceptance.json`,
`outputs/bots-decisions-final-acceptance.json`,
`outputs/bots-account-final-acceptance.json` and
`outputs/bots-decisions-legacy-upgrade.json`. The Cloudflare endpoint was
`https://docs.mcp.cloudflare.com/mcp`, serving public read-only documentation
without an account token. All four account assertions passed: one real provider
search, giver revocation after membership loss, an empty giver inventory and a
revoked bot grant after UI revocation. The upgrade record confirms resumed
original work, completed continuation, one request revision and no grant.

The completed recordings in the evidence bundle are:

| Recording | Duration | Observed workflow |
| --- | --- | --- |
| `outputs/bots-decisions-before.webm` | 19 seconds | Baseline shared question and blocked second sender |
| `outputs/bots-decisions-final.webm` | 21 seconds | Detached question, independent second sender and current-history answer |
| `outputs/bots-account-final.webm` | 22 seconds | Exact account consent, real provider result and revocation after membership loss |
| `outputs/bots-decisions-upgrade.webm` | 16 seconds | Legacy approval continued after runtime role replacement |

All four recordings were encoded and fully decoded during integration
verification. They use genuine sequential computer-use (CUA) captures from the
actual application, with idle waits shortened. They are edited capture sequences,
not continuous real-time video. The JSON records retain the corresponding
runtime assertions.

This acceptance update changes documentation only. All 1,588 non-documentation
files in both `work/bots-decisions-final-source.json` and
`work/bots-decisions-upgrade-source.json` match the frozen runtime checkout.
The complete Git tree changes when documentation is committed; runtime source
equivalence preserves the proof's pin to `6ca6fa03`. The publication handoff must
retain that comparison rather than label a later documentation tree as the
executed runtime.

The focused tests are
[`test_bot_connection_decisions_temporal.py`](../native/tests/test_bot_connection_decisions_temporal.py)
and [`test_bot_connection_decisions_slack.py`](../native/tests/test_bot_connection_decisions_slack.py).
Counts describe those runs only, not all domain or release checks.

**Rollout and Devin-style feature-parity gaps**

- Native protocol 28 declares activation, inherited decision mode and account
  intents through the existing cluster and all four role fingerprints; legacy
  protocol revisions remain 19. Protocol-27 owners cannot safely dispatch these
  decisions, and protocol-26 owners also lack `review_required` effect fences.
  Pause admission and retire all incompatible API, worker, broker and coordinator
  owners before cutover. Local admission/lock regressions do not qualify live
  retirement or rollback. Follow [the deployment contract](pydantic-deployment.md):
  compatible code must settle or cancel new pending work and retire incompatible
  workflows/checkpoints before older roles return. Reconcile uncertainty and stop
  late evidence producers. Never rename or clear receipts to bypass this check.
- Activation does not complete full parity. The pinned local account/provider
  and legacy-upgrade checks above passed. Live Slack activation, actual GitHub
  creation and analytics proof, and production cutover/rollback remain unqualified.
  Network/usage and bot-creation proposal domains remain separate work; their
  absence is not evidence that the current clarification path is disabled.
- Native Temporal server fairness requires qualification on the deployed server
  and configuration. SDK APIs and finite database scans do not establish queue
  fairness. Measure per-bot/sibling load, bounded waiting and saturation; qualify
  admission/execution limits, child-wait capacity, overload UX and spending overshoot.
- Release qualification must exercise PostgreSQL claim/review lock barriers,
  shared/exclusive authority gates, expiry during lock waits, late receipts and
  the final Stop-selection race. Preserve frozen migration identities and qualify
  both fresh-install and upgrade paths through v59 and v60–v66.
- Typed Event persistence consolidation and credential-inventory query bounds
  remain follow-ups. Retain domain-specific consent and fresh authorization when
  improving these mechanics; a generic approval engine would erase policy differences.
- Other inherited dialog focus sites and requester filtering after question
  pagination remain follow-ups; the pagination observation established no
  cross-requester disclosure. Task assignment's product UI still sends the sign-in
  field as email; canonical-ID entry there is separate from the sharing fix.

**Real-app acceptance recipe**

Use pinned baseline and final Moyai builds with isolated databases and authenticated
accounts. Run the same workflow on both revisions and record the visible behavior
alongside server revisions. Keep credentials and CSRF values out of evidence.

1. Create an isolated bot and a paused one-time automation scheduled well ahead.
   Keep it paused throughout and confirm its run history is empty.
2. Open `/#bots/{bot_id}/automations`, choose Manage → Edit, change the instructions
   and leave the draft open. Record its starting revision.
3. Using a second editor with the same authorized test account, update the automation
   once through the real API. Return to the draft and wait for its preview refresh.
4. Baseline: verify whether Save overwrites the newer instructions with the stale
   draft. Final: verify the draft stays visible, Save is disabled and the server
   retains the second editor's instructions. Load current version, review and save;
   check the next revision and unchanged paused state.
5. For effect review, use an eligible requester in a restricted chat, open a draft,
   then downgrade that account to viewer. Evidence must remain inspectable while
   outcome choices, notes and submission are disabled; no resolution write is sent.
   Restore contributor access and verify an explicit versioned review can succeed.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/me`, `POST /api/bots` | Verify identity and create the isolated bot. |
| `POST /api/product/automations` | Create with revision `0`, a stable request key and a paused definition. |
| `GET /api/product/automations?bot_id={id}` | Load the actual UI inventory. |
| `GET /api/product/automations/{id}/preview` | Observe revision and complete definition. |
| `PUT /api/product/automations/{id}` | Submit `{revision, request_key, definition}`; stale revisions return 409. |
| `GET /api/product/automations/{id}/history` | Verify that no occurrence was admitted. |
| `GET /api/sessions/{id}/effects`, `POST /api/effects/{id}/resolve` | Inspect evidence and record an authorized, versioned outcome. |

For source-outage, completion or late-acknowledgement behavior, use the actual
application and configured model/provider, retain provider evidence, and verify
that recovery does not duplicate a write. Synthetic React APIs, controlled model
fixtures and TestClient runs are supplementary; they do not establish live behavior.

**Primary references**

- Pydantic AI [toolsets](https://raw.githubusercontent.com/pydantic/pydantic-ai/main/docs/toolsets.md), [MCP](https://raw.githubusercontent.com/pydantic/pydantic-ai/main/docs/mcp/client.md) and [Temporal integration](https://raw.githubusercontent.com/pydantic/pydantic-ai/main/docs/durable_execution/temporal.md).
- Python [cancellation/timeouts](https://docs.python.org/3.13/library/asyncio-task.html), HTTPX [timeouts](https://www.python-httpx.org/advanced/timeouts/) and GitHub [rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).
- PostgreSQL [locking](https://www.postgresql.org/docs/17/explicit-locking.html), [queue-style selection](https://www.postgresql.org/docs/current/sql-select.html) and [notifications](https://www.postgresql.org/docs/current/sql-notify.html); SQLAlchemy [session refresh](https://docs.sqlalchemy.org/en/21/orm/session_basics.html).
- Temporal [failure handling](https://docs.temporal.io/develop/python/best-practices/error-handling), [child lifetimes](https://docs.temporal.io/develop/python/workflows/child-workflows.md) and [message handlers](https://docs.temporal.io/develop/python/workflows/message-passing.md); Slack [message delivery](https://docs.slack.dev/reference/methods/chat.postMessage/).
- React [effects](https://react.dev/reference/react/useEffect) and [state structure](https://react.dev/learn/choosing-the-state-structure); Radix [Dialog](https://www.radix-ui.com/primitives/docs/components/dialog).
- FastAPI [response models](https://fastapi.tiangolo.com/tutorial/response-model/), Hey API [fetch client](https://heyapi.dev/docs/openapi/typescript/clients/fetch) and Microsoft [Entra claims](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference).
