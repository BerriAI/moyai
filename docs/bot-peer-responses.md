# Replies to connected bots

When a bot delegates work to a connected bot and that task asks a question, the
original human can answer in the source conversation. The source chat shows
**Replies from connected bots**, identifies the bot asking, and uses Moyai's
existing question and action-approval forms.

An answer continues the exact waiting task with its original instructions,
model, payer and captured resource authority. It does not create membership in
the target bot or permit direct access to its conversations, settings or memory.
The source bot can retrieve the continued task's result with its existing peer
tools; answering does not manufacture a new source-model turn.

## Authority

Only the original requester, or a currently verified linked sign-in accepted by
the existing identity service, may answer. Other users of the source bot and the
source's owner do not inherit that right. The receipt ancestry must lead back to
this source conversation through native peer, delegation and approval receipts.
An unrelated task in the target's shared conversation cannot use that ancestry.

Current source access, every captured peer grant, lifecycle state, canonical
identity and original task authority are checked again at submission. Native
user locking and sorted bot locks serialize approval against revocation, and
the existing resume transaction provides idempotency and rejects conflicting
answers. Re-granting a connection does not revive an old captured grant.

The original human may answer ordinary questions or explicitly approve/decline
an existing deferred action under the captured authority. This does not grant
new credentials, account membership or browser sign-in. Credential requests,
browser-login requests and unknown secure deferred calls expose only a blocked
status through the peer path. No model can answer or approve for a person.

## Implementation

`BotPeerResponses` is an adapter over native deferred-result admission. It
reuses the SDK's question validation and results protocol, native resume CAS,
existing identity and bot authority, and Temporal's normal continuation.
No new agent runtime, scheduler, queue, schema or dependency is introduced.

The source-scoped list uses bounded recursive receipt ancestry, bounded pages
and encrypted cursors bound to the source and viewer. Replies are authorized
individually and returned with `Cache-Control: no-store`. The React panel uses
the generated OpenAPI client and the same shared pending-request form as a
normal conversation; polling pauses in hidden pages, and access loss clears
protected questions.

## Verification and limits

Tests cover original-requester eligibility, direct-target denial, peer-child and
multi-hop ancestry, pagination, secure-input blocking, changed and re-granted
authority, exact retries, conflicting answers and concurrent PostgreSQL
revocation. Real Temporal tests continue a target after its source turn has
completed and replay the source, waiting-target and resumed-target histories.
Browser fixtures cover responsive forms, keyboard choices, explicit approval,
accepted-state controls, retry identity, access loss and pagination.

Fixture tests are supplementary to the baseline/final actual application and
real-model proof delivered with the PR. This is a web workflow; Slack delivery
and credential acquisition through a source bot are not added here.

Devin's published documentation and the research bot did not establish this
specific behavior. The policy above is a Moyai design choice, not a claim of
observed Devin parity.
