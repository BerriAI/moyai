# General proactive attention

`kind="attention", attention_mode="discovery"` uses one standing, owner-approved
schedule for up to 30 private accounts, using only their approved read tools.
Each occurrence can research all captured accounts. Scheduled checks start with
a rotating batch of at most four accounts; provider events start with the account
that changed. This bounds initial host reads without limiting follow-up access.
The owner can opt in through
ordinary Dot chat; they do not configure a reminder for each finding. A private
prompt supplies priorities. Optional `attention_sources` provide owner-approved
GitHub repository URLs when the scope is narrower than an account. This option
requires the official GitHub read-only MCP endpoint and repository-bound read
tools. The host checks every read's owner/repository arguments and specific
method: repository lists, PR `get`, and issue/PR `get_comments` are supported.
Issue `get` and hierarchy methods are blocked because GitHub can enrich them
with cross-repository relationships. Records without a verified repository,
out-of-scope records and earlier item references are excluded. Every selected account needs
an approved repository in restricted mode; other providers support account-wide
discovery only in this slice.
GitHub rows need a provider URL to establish repository identity. Number-only
issue rows are excluded in restricted scans: GitHub can follow repository
renames, so the requested name alone does not verify the response. Structured
comment envelopes are decoded, and provider URL casing is normalized.
The existing automation tools own creation, review, enable, pause and timing.
Discovery does not introduce another scheduler or create automations per item.

Admission rotates through the stable sorted account pool in batches of at most
four. Existing committed occurrence records determine the next batch. Each
turn stores all approved accounts and a sealed plan with the initial scan focus.
Retries and process restarts retain that
selection; skipped admissions consume no batch, while failed admitted checks
advance rotation. Scheduled and manual checks share this sequence within the
current consent generation. The full captured pool remains subject to authority
checks. Available accounts do not count as checked until a provider read succeeds;
unvisited or incomplete accounts make coverage partial.

## Execution and privacy

New checks use one private SDK agent inside one Temporal turn:

1. The agent receives approved accounts, source restrictions, initial scan focus,
   current time, priorities, recent private conversation and saved findings.
   Approved connector reads, read-only personal memory and `search_dot_context`
   let it investigate related conversations before deciding what helps the owner.
2. Research and judgment form one structured assessment. The host validates
   account/source/version/quote evidence, actual coverage and item revisions.
   Historical findings and memory cannot substitute for current provider reads.
   The agent has no external write, computer, scheduling, delegation or
   memory-writing tools.
3. Settlement rechecks the pinned authority, updates items and publishes at most
   one message atomically through the existing delivery receipt. A quiet check
   may update items but leaves the public chat and SDK checkpoint unchanged.

The sealed research plan distinguishes new checks from historical occurrences.
The `moyai-dot-shared-context-v1` workflow patch selects the new agent. Historical
plans retain the prior two-phase execution and activity identities;
already-admitted checks never gain additional accounts.

The canonical admission fence prevents scheduled and manual discovery checks from
overlapping across both phases. Ordinary Dot replies and focused checks remain
independent. Temporal activity replay retains accepted research across worker
restarts; an explicitly failed check is visible as failed rather than quietly
retried with a fresh model budget. Input and tool limits fail visibly. A partial
or blocked scan is recorded in run history, never described as a clean quiet scan.
Provider pagination, next-page cursors and incomplete-result signals also make
a scan partial, as do failed, denied, interrupted or unrecognized tool results.
Unsupported rows inside a nonempty collection also make it partial; silently
dropped rows cannot turn a malformed response into a successful empty scan.
Native Notion records retain their own page properties or block text alongside
`last_edited_time`; child text is not borrowed as evidence for a parent. Native
Slack search, channel and thread reads use the same channel/message identity.
Their returned `revision` fingerprints the observed message text, because a
message's `ts` is not a last-modified timestamp. Each reply has its own identity;
optional metadata differences do not revise an unchanged root. Slack permalinks remain
provider metadata; the stable source ID is displayed when no common URL is available.
Known paginated tools also remain partial without explicit
first-page exhaustion evidence; bare arrays never imply complete coverage.
A snapshot older than fifteen minutes cannot publish.
The snapshot uses the existing encrypted Temporal payload/offload path and a
sealed native record. It is private execution data, not a public artifact.

## Persistent items

Items belong to the stable owner and selected account plus canonical provider
identity; provider versions are separate. The encrypted ledger records open,
resolved, dismissed and snoozed items. Owner edits win against stale judgments
and remain effective across source updates, schedule edits and replacement chats.
The **Following** dialog in Dot chat supports filtering, resolve, dismiss,
one-day snooze and reopen without replacing the chat draft. Silence or absence
from a bounded scan is not evidence of resolution.
Automatic resolution requires the host to verify a closed/merged GitHub issue or
pull request in the same provider record as the cited identity, version and
quotation. All versions seen in the scan must agree on closure, and the citation
must use the latest verifiable version; conflicting state or versions that
cannot be ordered remain owner-controlled. Partial or truncated scans never
auto-resolve items because discarded records could contradict a closed state.
Other resolution remains owner-controlled. Prose describing an
attempted fix cannot close an item.

Connection and policy authority is rechecked on research, judgment, delivery and
owner item access. Replacing an opaque credential or endpoint conservatively
starts a new account identity; prior private summaries and suppression choices
are not transferred without verified provider identity. Policy/name edits alone
retain item identity. Reopening or snooze expiry permits one fresh notification
of the same source version; merely editing a schedule or replacing the Dot chat
does not.

## Bounds and release

An observation can combine evidence from several accounts under a stable primary
item. The encrypted record retains each supporting account's identity. Revoking
or replacing one hides the combined finding; a supporting source version change
also changes the notification fingerprint. Existing single-source fingerprints
remain stable.

`search_dot_context` searches the 200 most recent accessible findings and returns
up to ten matches with their owner-controlled state and source. This is a bounded
working knowledge base, not a complete mailbox archive. Connector reads retrieve
older conversations as needed, while personal memory supplies saved preferences.

Bounds: 30 enrolled accounts, at most four initial host scans per occurrence;
one trigger; 2,000 characters of private priorities;
12 research tool calls and sixteen model requests; 30 returned records and 16,000
characters per tool result; 12 validated observations; connector discovery,
context recall and memory share the 12-call budget; 180 KB of serialized model input per request.
The investigation context includes the 30 most recent items and 15 chat messages
(1,500 characters each); every observed item's current revision is fenced even
when its summary is outside that context. The UI lists the 100 most recent items.
These are bounded attention checks, not exhaustive inbox scans.

## Skipping unchanged Gmail inputs

The host can prefetch the latest ten Gmail messages with bounded full bodies,
then pass those scalar records to research as untrusted provider evidence.
The SDK output validator and publication both verify citations; publication
reads the encrypted occurrence rather than trusting model-supplied records.
Read failures remain visible and fall back to ordinary tools.

Only accepted, successfully processed host inputs establish a history checkpoint.
Unchanged eligible Google cohorts settle without invoking either model phase.
Other providers continue normal research. Activity distinguishes
“No mailbox changes” from a newly read account and explains when no model ran;
it does not manufacture a fresh research-coverage result.

Account/consent changes, new private chat, unfinished or snoozed items, and a
three-hour reconsideration deadline prevent reuse. This checkpoint does not
change scheduled account rotation or implement whole-mailbox sync.
See [Gmail's checkpoint contract](gmail.md#dots-recent-message-checkpoint).

## Calendar changes and time

Calendar inputs use Google's official incremental sync tokens and the existing
read adapters. Each check enumerates the user's calendar list, including hidden
entries, and checks up to four calendars. Calendar IDs, access, timezone and list
metadata are part of the checkpoint. A truncated list, unreadable calendar, failed
read, truncated event or incomplete pagination cannot establish an unchanged
account. The model still runs and the check remains partial where necessary.

The initial event sync starts one day before capture with unexpanded events,
then incremental reads omit time filters and include cancellations. The host
accepts a replacement token only from the last page of a completed sync and only
after the same occurrence's research/result is accepted. Expired tokens (410)
discard incremental progress and require full reconciliation. There is no new
mutable cursor consumer, scheduler or recurrence implementation.

When research is needed, Google expands upcoming events in a fixed seven-day window.
Host input is bounded to 30 events and 16,000 scalar characters across calendars.
This is a bounded scan, not whole-account history. Provider URLs retain existing
item identities. Upcoming records without a provider URL make host input partial
and require ordinary research; the optimization does not replace an existing
bare-ID identity and bypass an earlier owner dismissal.
An unchanged check reuses that same window, not a newly shifted window. An
unchanged event entering its far edge can therefore wait until the next full
research (at most three hours of reuse, plus the existing check cadence). Events
approaching the 24-hour or one-hour preparation windows are already inside the
captured range and invalidate reuse at those boundaries.

Event equality alone never permits indefinite silence. The checkpoint records
the earliest future boundary at 24 hours before a start, one hour before a start,
the start, the end, or three hours after research. All-day dates use the calendar's
IANA timezone. The next scheduled or manual check at/after that boundary runs
fresh research even with an unchanged sync token. Acceptance checks the deadline
again so a result waiting past it cannot publish as unchanged. Open/snoozed items
and changed private context continue to bypass reuse.

**Timing remains limited by the existing schedule and account rotation.** These
deadlines invalidate reuse; they do not create earlier checks or exact reminders
by themselves. Activity explains when unchanged provider state skipped
the model and when Calendar timing required fresh research. Gmail-only histories
retain their existing wording.

## Calendar change wakeups

On a deployment with an HTTPS public URL, the first admitted Calendar attention
check registers Google `events.watch` channels for up to four readable calendars
in its current list. Existing proactive account consent is the authority; users
do not configure an extra reminder or webhook. Registration and renewal use the
same owner-scoped token resolver, official Google SDK and tools-capacity activity
as the account read. They add no Calendar write scope.

Channels request a one-day lifetime. Ordinary checks renew channels with less
than twelve hours remaining; the new receiver is committed before the previous
channel is stopped. Registration intent and tokens are persisted before the
provider call; the returned resource ID is committed before accepting change
notifications. Private fields are encrypted. Ambiguous
creation is bounded to two unexpired channels per account/calendar, including
older authority generations. Definite rejections release their reservations;
changes to the callback address require replacement. The initial `sync` callback
does not run the model. A change arriving
before the provider confirms the resource receives a retryable response.

Verified change hints enter the existing canonical event inbox. Repeated
deliveries and bursts coalesce; admission waits while another discovery check is
running and rechecks the saved owner/account authority. It starts with the changed
account directly rather than waiting for its scheduled rotation. A thirty-second
debounce and a six-event-checks-per-hour ceiling (or a lower configured limit)
bound interruptions and model work. The ordinary discovery read, judgment,
owner controls and notification delivery decide whether the user hears anything.
The callback contains no event content and never advances a Calendar sync token.

Scheduled checks remain the recovery path for missed callbacks, unavailable
receivers, watch failures or expired channels. New calendars are found at the next
ordinary account enumeration. Disconnecting, replacing, pausing or removing
attention consent rejects the old channel locally; remote channels without usable
credentials expire within their requested lifetime. This is not an exact
per-meeting timer or a delivery guarantee.

The channel table is native schema v46, with a frozen additive expansion. The V3
input activity and workflow patch preserve replay of V1/V2 histories. Deploy with
the normal versioned/drained worker procedure; old workers cannot execute V3.

## Gmail change wakeups

When the installation has configured an authenticated Pub/Sub subscription,
ordinary Gmail attention checks register and renew mailbox watches using the
existing per-user read-only OAuth grant. No additional user reminder is needed.
Google-signed notifications with the exact configured sender, audience and
subscription enter the same event inbox used by Calendar. Changes select the
affected account directly, with the existing thirty-second debounce and
six-event-checks-per-hour ceiling. Duplicate and initial watch notifications do
not create extra checks.

The notification contains a mailbox identity and history ID, not message
content. It is a hint to read current provider state, not a research result or
permission to notify. The normal incremental probe, research, judgment and
delivery controls still apply. Consent, account revisions and automation
generation fence both registration and admission. Scheduled checks recover from
missed delivery and watch failures.

The watch transport watermark is separate from the accepted research checkpoint;
only normal successful processing advances the latter. Native schema v47 and the
V4 activity preserve earlier workflow paths. See
[Gmail change wakeups](gmail.md#gmail-change-wakeups) for the lifecycle,
infrastructure settings and rollout requirements.

## Reused infrastructure

| Responsibility | Implementation |
| --- | --- |
| Scheduling, wakeups, replay and worker recovery | Existing canonical automations and Temporal workflow/activity execution |
| Model/tool loop, structured output and bounded correction | Pydantic AI agents, `NativeOutput`, validators and `UsageLimits` |
| Model-visible method restrictions | SDK `AbstractCapability.prepare_tools`; host checks still enforce dispatch |
| Persistent personal memory | Existing Harness memory capability, read-only during judgment |
| Item consistency and notification delivery | Existing database transactions, owner revision checks and delivery receipts |
| Account authority and private execution data | Existing grant checks, encrypted payload conversion and offload |
| Browser/API contract | Pydantic models → OpenAPI → generated hey-api client |

The new domain code decides what a Dot may observe, retain and publish. Provider
normalization only accepts verifiable records; it is not a new connector framework.
There is no new agent dispatch loop, scheduler, retry engine or memory store.
The extra research request allowance covers sequential tools and final typed
output; the SDK still enforces tool and token ceilings.

Existing focused attention definitions retain their old digests and workflow
path. Discovery requires native schema v31 and execution protocol 12; drain old
pollers and apply the registered additive expansion before enabling it.

Delivery in Dot chat, Slack delivery, native Gmail/Calendar read adapters and
owner-requested item-control tools have separate contracts and verification.
Permissioned external writes and delegated action-taking remain future work.
A GitHub MCP proof does not establish calendar or email behavior.
