# L4 guest execution protocol

New ordinary Lambda turns in **existing-product mode** select the session VM
before their first model request. The coordinator does not retry them centrally.
Standalone installations do not have the product inference broker and retain their
existing execution path. Worker and broker must agree on `ordinary-chat-v1`;
an older image cannot silently run a reduced agent. Advertising the protocol in
a candidate does not qualify that release for a fleet rollout.

## Target for ordinary Lambda chats

Selecting Lambda for a session must place its main agent loop in the
session's VM from the first model request, including turns that never use a
shell. Synchronous helpers run there with their parent. An independent child
chat gets its own session VM. Users do not select a second execution mode.
The central services still admit turns, authorize operations, retain results,
and coordinate recovery; they do not execute the new Lambda chat's agent loop.

A release can test this path on a limited set of sessions before cutover.
That is a rollout mechanism, not a permanent user preference. Existing
central workflow histories finish on their compatible worker. After cutover,
new Lambda work that cannot start or recover its guest must report that state
without silently starting a second agent centrally.

Release acceptance starts at the ordinary chat submission endpoint. Test both
a text-only turn and a turn that uses the computer and a synchronous helper.
Correlate the session VM and its protected worker receipt with the broker's
accepted root and helper operations. A successful command in Lambda proves
where the shell ran; by itself it does not identify where the agent ran.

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

The worker can use synchronous self-delegation. The `workspace-reads-v1`
profile exposes the read-only tools of the pinned Coder filesystem. The
`workspace-tools-v1` profile adds its shell, write and edit tools. Both profiles
use the ordinary agent's model preparation on the trusted broker, including
run-scoped instructions, model settings and each tool's ordinary policy. The
broker intersects the final request with the worker's executable definitions.
It dispatches one provider call; it does not execute the resulting tool node or
choose a successor. The guest SDK owns those transitions.

For a tool call the worker sends just the parent operation and call ID. The
broker loads the accepted arguments and recorded Lambda computer, then resumes
one native SDK tool node. Reads get a read-only workspace even on a writable
profile. Writes enter the same `Authority` / `ToolCaller` and effect dispatch
path as ordinary tools. At the physical tool boundary the broker checks the
SDK-validated arguments against a fresh validation of the retained raw model
call. The effect receipt and dispatch claim use the original raw fingerprint;
inserted defaults do not grant authority to change the arguments. A redelivery
can retrieve the typed effect result even when the outer tool receipt was never
published. Missing or uncertain dispatch evidence never authorizes another write.

A one-node projection does not register a second persistent SDK graph. The
broker does not store its transient SDK run ID as the VM's model history. The
session VM and ledger, rather than the projection's request lifetime, own the
turn and its operation IDs.

`ordinary-chat-v1` remains a release contract. The broker implementation under
qualification uses the ordinary agent's current definitions, including SDK tool
and skill discovery. It rejects model-selected tools that were not offered. The
protected worker serializes calls in model order; the broker refuses a call
until each earlier call in the same batch has a receipt. Neither change expands
an existing workspace-only credential.

A single-tool projection keeps the original provider response in SDK history so
ordinary approval hooks, including checks involving siblings, see the actual
proposal. The broker retains the SDK's tool result, retries, capability reveals
and accompanying media in encrypted storage. The worker receives a small graph
acknowledgement; the next provider step gets the canonical parts in SDK order.
An authenticated correction enters a new root model operation in the same
transaction as its delivery receipt. Helpers inherit that input's authority. A
correction that misses final settlement stays queued as a separate turn.

For human input, the broker can return a waiting conversation only after every
call has a retained disposition. It reconstructs the form from the original
model calls and trusted SDK deferrals, keeping completed siblings. A saved
external answer or denial is normalized with the SDK's `ExternalToolset`, which
has no executable handlers. For a positive approval the broker verifies the
saved decision, prepared input, original call and arguments. The resumed VM
dispatches approved calls in their original order through the shared effect
ledger, under the current permissions. Its first model request cannot start
until every approved action has a retained result. Denied siblings never
dispatch. A lost reply can recover a committed result without repeating the
action. An unresolved physical effect cannot be retried on that basis.

The image packager accepts `--guest-agent` for Ubuntu Lambda images. Both CPU
architectures and workspace user profiles share the same Dockerfile and the
hashed dependencies from `uv.lock`. The supervisor runs as VM root, the SDK
worker runs as a separate Unix user, and commands run inside an OCI workspace.
With `--user root`, UID 0 belongs to that workspace. The VM must have no AWS
execution role; the separate image-build role never goes into the VM.
The supervisor asks Podman to allocate a dedicated range of 65,536 user and
group IDs, and verifies the actual mapping before mounting the filesystem or
starting any commands. The initial namespace is never used for workspace root.

Only the workspace filesystem is checkpointed. The agent, its configuration
and the supervisor's transport credentials stay outside it. The supervisor
uses AWS-authenticated ingress and a per-VM token for private operations.
The host writes renewed credentials atomically under `/run/moyai`; the agent
can read them but cannot replace them. Packaging or successfully starting the
transport does not qualify session admission or replacement recovery.

At an ordinary root model step, the trusted broker can pair a verified
filesystem checkpoint with the current root operation, its input, the guest
incarnation, Temporal namespace UUID and workspace revision. The broker checks
the same state again after the upload. A stopped turn, changed permissions,
unfinished tool, human control lease or uncertain effect cannot publish or
reuse that pair. A matching pair identifies files for that point in the task;
the coordinator may use it only after AWS reports the recorded VM terminated or
missing. An unreachable endpoint or a terminating/suspended VM is insufficient.
The trusted supervisor restores the verified files, rechecks the complete binding
under the same database fence as Stop, and atomically binds a new VM and credential
incarnation to the existing root. The guest rejoins the same Temporal namespace and
workflow. If AWS terminates a restore before boot, a bounded series of idempotent
launches can advance only after provider confirmation of the preceding loss.
A retained terminal text response can settle after replacement; a model proposal
with an unsettled effect cannot authorize replay.

The bootstrap file must be private and, outside explicit loopback rehearsal,
live under `/run/moyai`, outside filesystem checkpoints. The namespace name and
recorded namespace UUID are checked; nonlocal operation requires TLS and a
namespace credential. These checks do not configure or certify the Temporal
server's authorization policy. The trusted provisioner must use the upstream
authorizer/JWT claim mapper and keep the internal frontend inaccessible.

Guest routes live under `/broker/native/guest/v2`, behind the existing broker
role and ownership middleware. They refuse remote dispatch on an API process.
Authentication binds to the original sealed incarnation, and result delivery
rechecks authority after provider completion. A partial, filtered, errored or
missing terminal disposition cannot settle a helper or root answer.

`GuestSupervisor` is the trusted entry point for launching or refreshing an
already admitted turn. It checks the VM's recorded image and version against
the configured Lambda image, verifies protected transport, and delivers
credentials directly to the supervisor. Its return value contains only
execution references. A worker reporting success supplies an operation ID;
the broker checks its accepted history before returning a `CompletedTurn`.
Stopping revokes broker authority before attempting remote process cleanup.

## Deployment prerequisites and release acceptance

For an existing-product Lambda installation, guest broker routes are enabled by default. An
operator can explicitly deny guest traffic with `MOYAI_GUEST_EXECUTION_ENABLED=false`;
this blocks new Lambda chat execution without changing its placement. Existing
session workspace references take precedence over the installation default.
Old Temporal histories without a recorded placement keep their existing behavior.

The trusted supervisor needs `MOYAI_GUEST_BROKER_URL` (the guest-reachable HTTPS
broker), `MOYAI_GUEST_TEMPORAL_ADDRESS`, `MOYAI_GUEST_TEMPORAL_ADMIN_KEY` for the
isolated service, and `MOYAI_GUEST_TEMPORAL_SIGNING_KEY`. An optional
`MOYAI_GUEST_TEMPORAL_CA` PEM configures the private CA for both clients. The
admin credential and signing key are secrets and are never sent to the VM.
`MOYAI_GUEST_BROKER_CA` trusts a private broker certificate without disabling
hostname verification. The optional `MOYAI_GUEST_TEMPORAL_ADMIN_ADDRESS` lets
the trusted provisioner reach the **same isolated Temporal service** through a
separate private route. It is never sent to the guest. A
cluster-internal coordinator address is not a guest broker URL. Do not direct
guests at a coordinator with unrestricted access or give a protected VM an AWS
execution role.

The coordinator uses Temporal activities to launch, check the result, renew the
lease and revoke an incarnation. It still owns final answer/checkpoint settlement;
revocation or a changed workspace between receipt and settlement cannot publish a
stale answer. Normal completion stops only the agent, retaining the session VM.

Before deploying the ordinary-chat candidate to a fleet:

- Qualify approval, denial and Stop through the authenticated chat endpoint
  against the production candidate. The local broker tests cover mixed
  decisions, requester revocation and loss before receipt publication; a
  real Temporal worker test also covers activity retry and history replay.
- Qualify dynamic connector discovery, permission changes, skills, media, and
  browser control on a real installation. The workspace tools profile remains
  limited to the pinned Coder functions; it cannot stand in for this proof.
- Admit independent child chats through the ordinary delegation service with
  separate session computers; carry child reports and mid-task guidance across
  waits. Test Stop and credential renewal during actual guest execution.
- Exercise planned rollover, credential renewal and recovery with an uncertain write.
  Retain evidence of an actual source loss and Stop during replacement allocation.
- Qualify the normal authenticated chat endpoint from a text-only first turn
  with no execution option, then a workspace write and helper on a second turn.
  Verify the same VM, broker receipts, and absence of central agent activity.
  Exercise the supported CPU and Ubuntu user combinations before promotion.

## Compatibility

Schema v61 adds the guest binding tables. Schema v63 adds the guest namespace
table after the shipped v62 gateway login migration. Both use the offline and
online migration registries. Protocol 29 requires managed brokers and workers to understand credential fencing and replacement observation. Existing histories have no guest binding and retain their execution
path. The guest workflow has its own name and activity registration contract.

Primary interfaces: the pinned Pydantic AI 2.55.0 / Harness 0.55.0 sources,
Temporal Python 1.34.0's worker and client APIs, and Temporal's official
self-hosted authorization documentation. The earlier L4 feasibility record
contains the isolated built-in authorizer measurements; this change does not
upgrade the SDKs or introduce another workflow engine.
