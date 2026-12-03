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

**Rollout and Devin-style feature-parity gaps**

- Old main only fences `pending`; it cannot safely consume `review_required`.
  Native protocol 27 declares this incompatibility through the existing cluster
  and all four role fingerprints; legacy protocol revisions remain 19. Existing
  PostgreSQL admission rejects protocol-26 overlap, and the exclusive runtime lock
  prevents activation while any old owner remains. Pause admission and retire all
  old roles before cutover. These local admission/lock regressions do not qualify
  live fleet retirement or rollback. Offline rollback stays paused until compatible
  code reconciles uncertainty, late evidence producers stop, and incompatible-state
  absence is verified. Never rename or clear receipts to bypass this check.
- `RunScope.bot_clarifications` remains `False`; production workflows do not
  enable it. Dependent clarification, tool-placement, schedule/peer proposal and
  secure chat-request paths remain staged. Activation requires replay-safe
  versioning, support across input surfaces, cancellation and actual-app proof.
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
