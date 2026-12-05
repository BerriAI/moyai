# Bot promises

A promise records a bot's commitment on one of its tickets. It has an outcome,
an owed-to description, a due time and a terminal delivery or withdrawal note.
Tasks, promises and recurring automations remain separate facilities.

The managing bot creates commitments through its admitted task. People who can
use the bot can change a deadline or close a promise from the board. Children
can read promises only on their assigned tickets; they cannot manage them.
Organization board sharing exposes promise outcomes and notes, alongside task
content, but grants no promise-management or conversation access.

## Execution and recovery

Temporal owns the timer and change signal. A transactional SQL outbox starts or
signals the workflow, and unique occurrence receipts prevent duplicate native
turns. A deadline or another person's relevant task-status change uses the
existing bot admission path and current coordinator.

The saved requester, canonical identity, billing authority, Slack source and
resource/peer grants limit every follow-up. Current access is rechecked before
admission and execution. Restarting a coordinator preserves commitments without
expanding access.

A due Slack-sourced promise refreshes its original requester's profile through
the existing bot installation before admission, outside the admission
transaction. A healthy refreshed profile preserves access; changed or revoked
identity still blocks the wake. Temporary provider failures use Temporal's
retry policy without consuming the occurrence or admitting model work.

A wake also carries bounded context from the original admitted task. Native
approval continuations resolve through their persisted parent receipts; a
later unrelated message cannot replace that context. Generated sources remain
identified as generated. The copied text grants no new authority, and omitted
text is reported rather than inferred. Original task text is not included in
the board's promise response.

Overdue commitments wake daily and close unconfirmed after seven days. A
delayed activity uses current time as well as its original Temporal timestamp,
so recovery from an outage cannot revive an expired obligation. Closure,
re-dating and expiry fence queued old wakes. A wake already executing can close
its own promise and finish its response.

Deadlines default to thirty minutes when unspecified, must be timezone-aware,
and cannot be more than one year away. At most three re-dates are allowed.
Writes use versions and idempotency receipts. Removing a ticket leaves its
promises owed; deleting the bot erases promise content and audit payloads.

## Memory and delivery

The coordinator uses the same bot-owned Harness memory after restart. This
allows a follow-up to read a customer record or corrected preference without
moving private data between unrelated bots.

No promise wake automatically posts to Slack. Owed-to text is a description,
not a recipient capability. An explicitly requested message uses the bot's own
Slack installation, recipient verification and existing delivery ledger.
Only a confirmed `sent` receipt is evidence of message delivery; a queued or
uncertain send is not a fulfilled notification promise.

## Verification

Regression tests cover the lifecycle, original-request context, approval
continuations, expiry after an outage, restart, memory isolation and revocation
between staging and Slack delivery. Temporal histories are replayed using the
SDK. Controlled Slack responses and deterministic models are supplementary
tests; actual app/model and isolated live Slack verification remain separate
qualification requirements.
