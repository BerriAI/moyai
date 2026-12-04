# L4 guest execution protocol

In this branch, new ordinary Lambda turns select the session VM in trusted
preparation, before the first model call. The coordinator never retries them as
central turns. This is **placement**, not a qualified cutover: the current broker
and test image implement reasoning, synchronous helpers, and workspace reads.
They do not implement the full ordinary-chat contract. The launcher reports
that missing capability and preserves the message instead of silently running
a reduced agent. No user preference can bypass this check.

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

The original worker protocol exposes reasoning and synchronous self-delegation.
The `workspace-reads-v1` profile also supports the read operations of the pinned
Coder filesystem capability. The model sees the real SDK schemas. The protected
worker advances its graph and asks the broker for the result by parent operation
and tool-call ID. The broker looks up the accepted arguments, attaches a read-only
view of the recorded Lambda workspace, and advances the ordinary SDK agent through
exactly one tool node. It never advances a model request node. The first retained
result is authoritative across retries, including its SDK timestamp. A read cannot
be upgraded to a command, write, or different file by changing the HTTP request.

The profiles describe capabilities of a pinned image and its broker. The ordinary
launcher requires `ordinary-chat-v1` on both sides. Do not advertise that profile
until the acceptance cases below pass: the current read adapter cannot safely
execute arbitrary tools, resolve human decisions, or recover a replacement VM.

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

For a Lambda installation, guest broker routes are enabled by default. An
operator can explicitly deny guest traffic with `MOYAI_GUEST_EXECUTION_ENABLED=false`;
this blocks new Lambda chat execution without changing its placement. Existing
session workspace references take precedence over the installation default.
Old Temporal histories without a recorded placement keep their existing behavior.

The trusted supervisor needs `MOYAI_GUEST_BROKER_URL` (the guest-reachable HTTPS
broker), `MOYAI_GUEST_TEMPORAL_ADDRESS`, `MOYAI_GUEST_TEMPORAL_ADMIN_KEY` for the
isolated service, and `MOYAI_GUEST_TEMPORAL_SIGNING_KEY`. An optional
`MOYAI_GUEST_TEMPORAL_CA` PEM configures the private CA for both clients. The
admin credential and signing key are secrets and are never sent to the VM. A
cluster-internal coordinator address is not a guest broker URL. Do not direct
guests at a coordinator with unrestricted access or give a protected VM an AWS
execution role.

The coordinator uses Temporal activities to launch, check the result, renew the
lease and revoke an incarnation. It still owns final answer/checkpoint settlement;
revocation or a changed workspace between receipt and settlement cannot publish a
stale answer. Normal completion stops only the agent, retaining the session VM.

Remaining before `ordinary-chat-v1`:

- Preserve the ordinary agent's dynamic instructions and existing shell, file
  writes, browser, connector, skill, independent-chat and approval policies. Reuse
  each SDK dispatch path with its accepted arguments, receipts and result type.
- Exercise Stop and mid-task steering, deferred replies, history handoff and
  credential renewal across guest and coordinator lifetimes.
- Bind graph state to a verified filesystem checkpoint on a replacement VM.
  Fence the old incarnation and uncertain effects; verify recovery during actual
  VM termination and planned rollover. A worker-process restart is insufficient.
- Exercise the normal authenticated chat endpoint with real model and Lambda
  from the first text-only turn, then with a tool, helper and second user turn.
  Verify the same VM, broker receipts and no central model activity. Qualify both
  architectures and Ubuntu privilege profiles before rollout to product-dev.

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
