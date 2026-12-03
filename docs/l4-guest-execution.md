# L4 guest execution protocol

This is the first executable guest slice on top of the recovery foundation. It
provides server-owned operation admission and a separate SDK worker for model
reasoning and synchronous task-scoped helpers. Ordinary chat execution remains
on the existing trusted worker. `MOYAI_GUEST_EXECUTION_ENABLED` defaults to false;
turn/session admission does not yet select this runner.

## Trust and reuse

The guest factory uses the pinned `Agent`, `TemporalDurability` and `SubAgents`.
The SDK owns graph execution, helper lifetime and Temporal replay. The guest
imports no application `Runtime`, `Database`, `RunScope`, cloud-control client or
ObjectStore. Its process receives only a short-lived broker token and credentials
for its own separately provisioned Temporal namespace.

The trusted broker uses the existing models, product inference admission,
root-turn budgets, retained responses, encrypted ObjectStore and response-task
ownership. It does not poll the guest's Temporal queues. A namespace write
credential can poll arbitrary queues inside that namespace; queue naming cannot
make one of those queues trusted.

`GuestExecutions` owns credential and causal-operation bindings. It shares the
existing database authorization and Stop fence with effect dispatch. A guest
supplies an opaque operation ID, never a `RunScope`, model selection, gateway
settings, tool arguments or transcript. The broker constructs requests from
accepted server state. Temporal activity IDs and guest SDK run IDs do not enter
logical inference identity.

The shared effect dispatcher also checks the admitted operation's argument
fingerprint before claiming an effect. An internally reserved receipt cannot
override the model-selected arguments. Ordinary-tool integration must use the
trusted SDK validator to establish the same canonical arguments at admission
and dispatch; it cannot bypass this check to accommodate inserted defaults.

## Admission and retained results

The trusted launcher binds the admitted turn to its recorded computer, initial
input, one incarnation and one root model operation. Repeating launch recovers
the same credential and root operation. Changed input/computer, expiry or
retirement cannot silently start another run.

Model admission binds the issued operation to the actual outbound request
fingerprint inside the existing inference transaction. A matching completed
request returns retained evidence. The previous foundation's uncertain-request
barrier still applies. Broker-owned response tasks survive the guest connection
and participate in existing shutdown and drain handling.

Only trusted model dispatch publishes a model result. It writes the SDK-encoded
response to encrypted storage before publishing its reference and model-selected
call bindings. No guest endpoint accepts model-result publication.

When two brokers decode the same retained wire response concurrently, the first
accepted typed result remains canonical. A second decode may differ only in the
SDK's observation timestamp; it returns the original accepted bytes and call
bindings. Any other difference is refused, and storage reads stay outside the
admission transaction.

A helper is admitted only from a retained `delegate_task` call. Its assignment,
model and root authority come from the server. It receives a stable child lineage
and initial operation; retrying the delegation does not reset its state. The
shared depth policy remains root, child, grandchild. Independent child chats and
their existing computers are unchanged.

The parent can advance only after each selected call has a retained result.
Helper completion uses the child's retained terminal model output; guest-reported
text cannot settle it. Root completion similarly returns a `CompletedTurn` built
from the server's canonical conversation and model results. The guest workflow
returns only the terminal operation ID.

## Current executable surface

The worker currently exposes model reasoning and synchronous self-delegation.
Its tool definitions are obtained from the actual Harness toolset. It does not
expose shell, filesystem, browser, connector, human-question or persistent-chat
tools. Unknown or unresolved calls cannot advance the accepted frontier.

This small surface is an integration stage, not a replacement for the ordinary
Moyai agent. It avoids importing the privileged capability composition into a
root-enabled guest or duplicating its authorization policy.

The existing image packager accepts `--guest-agent` to include this runner in a
Lambda image. Its dependencies are exported with hashes from the existing
workspace `uv.lock` using the native `guest` dependency group. Both CPU
architectures and user profiles share that build path. Only the guest modules
are copied; the application Runtime, database adapters and cloud clients are
excluded. Image packaging does not enable session admission or qualify the
image on the provider. Bootstrap files belong in the private `/run/moyai`
directory created for the configured guest user.

The bootstrap file must be private and, outside explicit loopback rehearsal,
live under `/run/moyai`, outside filesystem checkpoints. The namespace name and
recorded namespace UUID are checked; nonlocal operation requires TLS and a
namespace credential. These checks do not configure or certify the Temporal
server's authorization policy. The trusted provisioner must use the upstream
authorizer/JWT claim mapper and keep the internal frontend inaccessible.

Guest routes live under `/broker/native/guest/v1`, behind the existing broker
role and ownership middleware. They refuse remote dispatch on an API process.
Authentication binds to the original sealed incarnation, and result delivery
rechecks authority after provider completion. A partial, filtered, errored or
missing terminal disposition cannot settle a helper or root answer.

## Remaining integration before enabling session admission

- Connect the runner to the existing submit-once command supervisor and trusted
  `TurnWorkflow` lifecycle, including Stop, steering and cleanup.
- Implement namespace provisioning and scoped credential issuance, renewal and
  retirement. The current broker token expires after fifteen minutes; the
  runner does not renew it or replace a retired incarnation.
- Add ordinary tools through the existing trusted capability/dispatch
  implementations, retaining operation-specific approvals and evidence origin.
- Bind accepted graph/results/helper state to a verified filesystem generation
  before replacement-VM recovery or planned rollover. No new code here accepts
  a filesystem checkpoint or claims it restores process/browser memory.
- Qualify cross-namespace access denial, old-incarnation races, actual Lambda
  replacement, ARM/x86 images, root/nonroot profiles and planned lifetime rollover.

Local process-kill/replay tests cannot substitute for these VM and deployment
checks. Guest mode must remain unavailable to ordinary session admission until
the complete supported surface and recovery contract are qualified.

## Compatibility

Schema v61 adds only the guest binding tables through both registered migration
paths. Protocol 28 requires all managed brokers/workers to understand the guest
scope fence. Existing histories have no guest binding and retain their execution
path. The guest workflow has its own name and activity registration contract.

Primary interfaces: the pinned Pydantic AI 2.55.0 / Harness 0.55.0 sources,
Temporal Python 1.34.0's worker and client APIs, and Temporal's official
self-hosted authorization documentation. The earlier L4 feasibility record
contains the isolated built-in authorizer measurements; this change does not
upgrade the SDKs or introduce another workflow engine.
