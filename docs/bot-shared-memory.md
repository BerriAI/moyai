# Bot-owned shared memory

The [canonical bot architecture contract](moyai-bots-design.md) defines shared
knowledge, authority, audience, failure and release semantics.

Bots created from schema v52 onward keep one persistent memory namespace for
their web chat, authorized Slack audiences, children and restarted coordinators.
PR bots, calendar bots and other bot identities have separate stores. Memory is
explicitly written by the agent using the existing Harness memory capability;
the application does not automatically turn every message into a saved note.

Changing a provider or peer grant changes permission for future calls, not the
bot's saved knowledge. Existing execution still reauthorizes the original
sender, bot lifecycle, Slack origin, payer, resources and peers on every memory
operation. A revoked execution cannot use the stable namespace to keep running.
A new authorized turn uses the bot's current grants and can read retained notes.
The human Memory library requires Can use, and deletion additionally requires
Can configure. Sharing a bot exposes its saved knowledge to its authorized users.

The implementation reuses the Harness store, search, expected-version writes and
operation receipts. It adds no parallel memory database, filesystem sync engine
or credential cache. Agent operations and human file controls resolve the same
namespace. Bot deletion already removes the entire bot prefix, including shared
and historical namespaces. Deleting a saved file does not erase chat history or
information already loaded into a running session.

## Compatibility

The additive `moyai_bot_shared_memory` record is created in the same transaction
as a new bot. Creation retries preserve that choice. Absence means the historical
audience-and-grant namespace, byte for byte. Schema v52 registers both the product
migration and its frozen online expansion; it does not backfill existing bots.

Admission freezes `memory_scope` in the sealed execution authority. Historical
receipts default to `audience`; execution rejects a mismatch with persisted
policy or a caller-supplied replacement. Children and approvals inherit their
parent's captured policy. The read API reports `memory_scope` so the UI describes
the actual behavior.

Existing bots need a separate reviewed migration. Merely enabling shared memory
on an old Slack conversation could let that conversation copy private historical
context into the shared store. This change deliberately provides no toggle or
namespace union. Downgrading to software that predates shared memory will not
show new shared notes; restoration requires compatible software, not a data
rewrite.

## Parity and verification

Shared saved notes match the documented bot-owned memory model. This change
does not unify web and Slack conversation transcripts. A shared coordinator,
reviewed legacy migration, broader Slack source policies and the remaining
customer-management workflows still require separate qualification.

Tests cover actual native admission and Harness storage for Slack/web recall,
children, restarted conversations, provider revocation, independent bots,
historical receipts, namespace escape attempts, stale edits, permission loss,
and human deletion. SDK Slack fixtures are not live Slack proof. Required
before/after application evidence uses the same HTTP workflow on baseline and
final local deployments with a real configured model.
