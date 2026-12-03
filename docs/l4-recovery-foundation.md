# L4 recovery foundation

This change closes lost-result and duplicate-dispatch gaps in the existing
trusted Moyai worker and model broker. It does not move the agent into a guest
VM or enable replacement-VM recovery.

## Dispatch and results

`EffectReceipts` reserves writes under the existing session-wide pending-effect
fence. New Temporal histories attach `moyai-effect-results-v1` to guarded tools.
The existing `AuthorizedActivity` interceptor validates the reservation's
session, turn, actor, name and argument fingerprint, then atomically claims one
physical attempt with a server-generated UUID. Redeliveries cannot reacquire
that claim. A timeout, generic failure or expired worker lease is not evidence
that an external action did not execute.

The interceptor stores the SDK activity's typed result in the existing encrypted
`ObjectStore` before returning it. It uses the activity's actual payload
converter and registered result annotation, including structured tool failures
and media. The stored payload carries a format version and schema fingerprint;
there is no separate replay engine or custom serialization of arbitrary Python
objects. A duplicate delivery
returns that result. Missing or incompatible evidence refuses execution.
Browser and shell retain their existing finer dispatch phases and reconciliation.
Publication of an already-admitted result can finish after Stop, but retrieval
and new dispatch still require current scope authority.

The model broker retains complete HTTP responses in encrypted objects, separate
from the content-free inference-usage ledger. A retry must match the original
logical activity/ordinal, turn, session, payer, authority revision, gateway/key
scope and exact request fingerprint. It returns the saved response without a
provider call, additional usage row or budget charge. Existing paid records with
no retained result remain replay barriers.

The broker owns an admitted foreground request independently of the consuming
HTTP connection. Disconnect closes the bounded forwarding queue; the broker
finishes receiving and retaining only that already-admitted response. It starts
no follow-up work. Existing shutdown and capacity-loss cancellation remain in
force. Responses are bounded to 32 MiB and the configured model timeout. The
terminal SSE chunk is withheld until the complete response is retained. Partial
streams and interrupted provider operations are never stored as recoverable
results.

## Authority and compatibility

The logical identities in this release come from Moyai's trusted coordinator,
SDK call context and signed broker envelopes. They are **not** an interface for
root guests to supply workflow IDs or mint new authorized operations.

The tool preparation marker preserves earlier Temporal histories. There is no
new workflow-side replay loop. Native protocol 27 changes the existing role
compatibility contract so an older distributed worker cannot join the new
execution fleet and ignore dispatch claims. Native schema v60 adds nullable result references
and dispatch/fingerprint columns through both the explicit migration registry
and its frozen online expansion. Historical manifests are unchanged. Existing
product startup remains read-only verification; standalone bootstrap adds
registered nullable columns under its existing schema lock.

## Remaining L4 integration

Before enabling guest execution, bind guest requests to server-accepted
frontiers and parent/helper lineage, fence VM incarnations, integrate the minimal
guest adapter using the supported Temporal/Pydantic interfaces, and restore
matching graph and filesystem checkpoints. Temporal namespace authorization,
token lifecycle, actual Lambda replacement and planned rollover still require
implementation and qualification.

Framework replay does not restore arbitrary live processes, browser state, or
an external action whose outcome was never authoritatively retained.
