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
cannot answer a downstream bot's question/approval through A; that is a
separate source-bound continuation feature. No bot approves for a person.
