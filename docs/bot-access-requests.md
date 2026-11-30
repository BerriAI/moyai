# Bot access requests

A signed-in individual who follows a bot link without Can use can request access.
The creator sees a persistent notification in Bots. People with Can share can
review requests under **Sharing → Who can use**, including maintainers who cannot
read the bot's conversation. Approval grants only Can use and preserves existing
Can configure and Can share permissions.

The reviewer must acknowledge access to existing conversation history, memory,
managed sessions and granted resources. The normal canonical-account lookup,
membership mutation, bot authority revision and audit receipt apply. A requester
cannot approve or decline their own request, even if they have Can share.
Revocation uses the existing sharing controls.

## Request lifecycle and privacy

- Missing, archived, deleted and inaccessible targets show the same generic
  requester screen. It does not disclose a name, owner, profile, resource or
  membership directory. The requester receives only a state and revision.
- A pending receipt means the request was recorded. It does not promise that
  a bot exists or that anyone received a notification. Only active or paused
  bots appear in the administrative review projection.
- Requesters can cancel a pending request, see an explicit decline, and request
  again after cancellation, decline or loss of previously approved access.
  Repeated submissions do not create additional pending notifications.
- One persistent row identifies each requester/target pair. Requests have their
  own revision. Approval and cancellation serialize on that row; a stale
  decision cannot approve a later request or leave a partial membership grant.
- Notes are optional, limited to 1,000 characters and encrypted at rest. Only
  current sharers see them. They never become messages or model instructions.
  Bot removal erases notes while preserving opaque requester receipts.
- A signed-in person can have up to 50 pending receipts, including unavailable
  targets. Lists use bounded, access-filtered pagination. Creator notifications
  use the existing visibility-aware UI polling and remain separate from chat.
- Account changes invalidate old admitted identities. Review resolves the stable
  canonical requester ID again; a reassigned email cannot redirect the grant.

The request table intentionally has no bot foreign key. Storing a receipt only
for existing bots would turn submission, cancellation and status reads into a
bot-existence oracle. A receipt conveys no execution or membership authority.
All reviewer operations require the target bot's current Can share permission.

## Implementation

`BotAccessRequestsService` owns the lifecycle and the administrative projection.
`Bots._recipient` and `Bots._set_member_in` are shared by direct sharing and
request approval. FastAPI exposes Pydantic contracts through the generated client;
the UI uses the existing shadcn/Radix forms, dialogs and read/write hooks.
Schema v48 adds one table through the existing explicit and frozen additive
migration mechanisms. No alternate permission engine, scheduler or notification
transport is introduced.

The core request/Can share review/Can use grant and creator notification follow
[Devin's documented access requests](https://docs.devin.ai/work-with-devin/bots/access-and-security#access-requests).
The generic target screen, cancellation, re-request rules, in-app notification
location and revision semantics are Moyai design choices; Devin did not document
or demonstrate these details in the research thread.

This implementation covers human requests. Requests from other bots and their
transitive audiences still require a separate execution-authority design; this
does not claim that part of Devin parity.

## Verification

Domain and HTTP tests cover private/missing/archived/deleted target equivalence,
encrypted notes, independent permissions, explicit history consent, self-review,
stale decisions, cancellation/approval races, identity loss, email reassignment,
revocation, notification scoping, pagination and deletion cleanup. PostgreSQL
tests exercise actual concurrent transactions and canonical identity checks.
Browser tests exercise the real React UI with synthetic API responses.

Before/after application proof must additionally run the baseline and final
revisions with two isolated individual accounts: create real bot history as the
owner, follow its link as the requester, request and cancel, request again, review
and approve as the owner, then read the same pre-existing chat as the requester.
Also verify decline, revoked access, and that no configure/share permission was
added. Fixture tests are supplementary to that actual-app proof.
