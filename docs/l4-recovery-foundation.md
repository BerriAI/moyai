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

Marked reservations normalize typed arguments with Pydantic's JSON serializer,
matching the SDK's activity wire format. The durable reservation returns the
accepted wire arguments for dispatch, so replay does not recompute collection
ordering in a replacement process. The SDK revalidates them inside the activity.
Unmarked historical reservations keep their original inputs and old `None`
reservation results remain decodable.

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
no retained result remain replay barriers. A complete response that could not be
retained is still delivered: withholding it does not undo the charge, and a
caller that is handed half an answer asks for it again. Its record has no
retained result, so it is a replay barrier like any other.

The broker owns an admitted foreground request independently of the consuming
HTTP connection. Disconnect closes the bounded forwarding queue; the broker
finishes receiving and retaining only that already-admitted response. It starts
no follow-up work. Existing shutdown and capacity-loss cancellation remain in
force. Responses are bounded to 32 MiB and the configured model timeout. The
terminal SSE chunk is withheld until the complete response is retained or its
retention has failed. Partial streams and interrupted provider operations are
never stored as recoverable results. Finite JSON responses are withheld the same
way.
SSE framing accepts LF, CR and CRLF across transport chunks; an unterminated
event recovered by the accounting parser alone cannot authorize result replay.

SDK model compaction and Harness summarization use the same scoped inference
context as ordinary requests. Background review responses share service-owned
cleanup and survive caller cancellation. Their existing 8 MiB bound applies
during both retention and forwarding, with the same foreground-preemption policy.
The existing broker ownership registry includes detached producers in planned
quiescence, ownership-loss cancellation and shutdown drainage.
Shutdown before the transport creates a usage capture remains a known-unsent
admission refusal; cancellation after that boundary retains receipt evidence.
The route also observes owner completion so shutdown before the producer starts
cannot strand a caller waiting for headers or appear as maintenance preemption.

## Authority and compatibility

The logical identities in this release come from Moyai's trusted coordinator,
SDK call context and signed broker envelopes. They are **not** an interface for
root guests to supply workflow IDs or mint new authorized operations.

The tool preparation marker preserves earlier Temporal histories. There is no
new workflow-side replay loop. Native protocol 27 changes the existing role
compatibility contract so an older distributed worker cannot join the new
execution fleet and ignore dispatch claims. Native schema v60 adds nullable result references
and dispatch/fingerprint columns through both the explicit migration registry
and its frozen online expansion. Historical manifests are unchanged. Startup
remains read-only verification.

The role contract covers managed Moyai workers. It is not a Temporal namespace
ACL and cannot prevent an independently authorized, unmanaged poller from
joining a queue. Old unmarked pending activities continue through the legacy
path; they do not acquire a new guarantee retroactively.

## Remaining L4 integration

Before enabling guest execution, bind guest requests to server-accepted
frontiers and parent/helper lineage, fence VM incarnations, integrate the minimal
guest adapter using the supported Temporal/Pydantic interfaces, and restore
matching graph and filesystem checkpoints. Temporal namespace authorization,
token lifecycle, actual Lambda replacement and planned rollover still require
implementation and qualification.

Framework replay does not restore arbitrary live processes, browser state, or
an external action whose outcome was never authoritatively retained.
