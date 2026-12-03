# Bot connection requests

A person with **Can configure** on bot A can request A → B using B's known
Moyai link or ID. Someone else with **Can share** on B reviews it. Approval
creates the existing directional peer grant. It does not add the requester or
A's users as human members of B.

The source form is under Sharing → What it can access → Requests to other bots.
Target reviews appear under Sharing → Who can use and in the creator's request
page. Creators' inventory notifications include both human and bot requests.
Creator-owned connections can still use Your bots without a request.

## Consent and privacy

The source configurator acknowledges sharing A's identity, direct audience
counts, their own name/sign-in account and an optional note with B's reviewers.
The target review includes A's current direct user and incoming bot counts,
and explicitly describes indirect and future audiences. Approval permits
those users to reach B's existing web history and granted resources through A.
It grants no direct settings access, memory-file access or Slack export.

The source receipt contains only the target ID they supplied, state and
revision. Unavailable and private targets produce the same receipt. There is
no private-bot directory. Notes are encrypted and never added to model context.
The target name and conversations remain inaccessible before a grant.

## Existing authority and durability

`BotPeerRequests` owns request transactions and review projections. It calls
`BotPeers._grant` for approval; the existing execution, account, payer and
revocation boundaries remain authoritative.

- A unique source/target pair retains one request identity across cancellation,
  decline and subsequent requests. Exact retries return the current receipt;
  stale different commands conflict.
- Source locks serialize first creation, the 50-pending-request limit and
  cancellation. Review acquires both bot locks in stable order, then rechecks
  the request and both bot revisions.
- Approval revalidates the original requester's canonical individual account
  and current source configuration permission. Requesters cannot self-review.
- Request edits and declines advance administrative revisions; approval uses
  the existing authority revision changes. Existing turns cannot silently gain
  access: send a fresh source message after approval.
- Archive/deletion cancels requests touching either endpoint and clears notes.
  Unarchive never restores them or their grants.
- Lists use bounded cursor pages; audience counts and profiles are batch reads.

## Requests from chat

With the staged `bot_clarifications` contract, the shared coordinator uses
`bot_peer_propose_request`. It records an immutable encrypted Event without
sending an access request or disclosing anything to the target. A current
source configurer reviews the exact note and accepts disclosure under
Sharing → What it can access → Bot connection proposals. That configurer
becomes the canonical requester; the original proposer stays in the proposal
record. Request creation and proposal resolution commit in one transaction.

The tool returns immediately, leaving the coordinator available. Stop/Recycle,
source/request revisions, expiry and source authority changes invalidate the
pending intent. Duplicate decisions return the same resolution. A transient
authority failure leaves the review pending. The initial per-bot bound is ten
pending proposals with seven-day expiry. These are product limits, not protocol
requirements.

Needs you links configurers to this review. Personal dismissal never approves
or cancels a source proposal. A use-only sender cannot inspect administration
details or acknowledge disclosure on behalf of a configurer. Target-side
sharing approval remains separate.

Older execution keeps the existing tools and continuation contract:
`bot_peer_request_status` checks a known ID. `bot_peer_request_access` requests
or cancels using that receipt's revision. Both require source Can configure;
the mutation also uses Pydantic AI's native deferred human approval. The model
must explain disclosure before requesting. Rejection writes no request.

The tools are available to root web bot runs even without an existing peer
grant. They use the existing FunctionToolset, durable operations, ToolCaller,
native continuation authorization and Temporal patching. Database writes
revalidate the original source scope under the source lock. There is no new
approval engine or runtime. The target grant still requires separate human
review through its sharing controls.

Automatic private same-creator connections from chat are still unfinished.
They must not be forced through the cross-owner two-human request flow.
The existing Your bots UI grants directly. See the canonical architecture
contract for private-audience proof, stable lock order and fresh execution
requirements before implementing the automatic path.

## Verification and limits

Tests cover typed HTTP responses, identical unavailable-target receipts,
permissions, exact retries, canonical identity changes, concurrent cancellation
and approval, lifecycle cleanup, stale reviews and direct-access denial.
Real Temporal tests exercise approved and rejected chat requests without
preexisting grants and replay both histories. Browser tests cover consent,
private receipts, foreign-link rejection, conflicts, permission loss, current
source audience revisions, notification routing, keyboard focus and both
themes at 320/768/1440 pixels.

Actual application before/after evidence is delivered with the PR separately;
synthetic API or model tests do not establish live model behavior.

This adds cross-creator requests for web grants. A source-only user still
uses the separate source-bound continuation module for downstream questions
and approvals. This request module cannot answer or approve on a person's behalf.
