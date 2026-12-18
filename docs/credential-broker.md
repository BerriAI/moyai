# Per-turn credential broker

A session owns the workspace and reply destination. A run owns execution authority. Web admission uses the authenticated user; Slack admission uses the verified message author's linked Moyai account. An unlinked participant in an eligible thread is prompted to link and can run without personal credentials. Automatic runs have no human identity. Web session access remains owner-only.

## Architecture

```mermaid
flowchart LR
  Web[Authenticated web request] --> Admission
  Slack[Verified Slack event] --> Admission
  Auto[Automatic work] --> Admission
  Admission --> Run[Run: immutable initiator and source]
  Admission --> Session[Session: ownership, workspace and replies]
  Run --> Broker[Server credential broker]
  Broker --> Auth[Encrypted user secrets and account grants]
  Broker --> Relay[Git read, model and connector relays]
  Broker --> GitHub[GitHub PR operation]
  Relay --> Runner[Run-scoped harness]
  Broker --> Pending[Encrypted single-use PR approval]
```

## Sequence

```mermaid
sequenceDiagram
  participant A as Requester A
  participant B as Participant B
  participant M as Moyai server
  participant R as Runner
  A->>M: Start turn
  M->>R: Run with A's credential scope
  B->>M: Send a message while A runs
  M->>M: Queue a new run for B, do not steer A
  R-->>M: A finishes
  M->>R: Run with B's scope; discard A's warm harness
  R->>M: Request PR as the original requester
  M-->>R: Structured handoff required
  M-->>A: Ask for exact approval in a fresh message
  A->>M: Approve the pending PR in a fresh turn
  M->>R: Run with A's scope; discard B's warm harness
  R->>M: Submit handoff ID and exact PR operation
  M->>M: Validate the approval and consume it once
  M-->>R: Push and open PR using A's linked GitHub account
```

## Threat model

- Message content, tool calls and model output are not identity. The server derives identity before admitting a run and does not let later messages change it. Expired or completed-run capabilities and mismatches in principal, sandbox or writer epoch are denied.
- The Git read relay accepts only upload-pack; upstream installation fallback is contents-read. The PR tool verifies the checkout and passes a sealed capability, not the linked GitHub token, to the runner. The server checks the run binding and current GitHub permissions, rejects the default branch, and accepts a single receive-pack update to the specified branch and commit. It consumes the write capability before forwarding the update.
- Handoffs bind the original requester and repository, checkout path, branch, head SHA and base. The requester must author the exact approval command in a new turn. An atomic consume prevents retrying the same approval. Failed writes require a new request. Ordinary turns keep their own authority.
- Personal secrets are encrypted with associated data binding them to the user. Settings exposes only names. The current harness gets values as `MOYAI_SECRET_<NAME>`. Known values are redacted from complete events, and text and thought deltas are suppressed on secret-bearing turns so split values do not enter the activity stream.

## Residual risk

Non-owner participants cannot use orchestration. Its write tools create or steer sessions and schedule wakes relative to the caller session; granting them to a participant requires separating that authority from the shared thread owner's session. Session lookup still queries the linked run initiator's own sessions.

The workspace persists by design. In the sandbox image the runner uses UID 1000 and the harness uses UID 1001. On principal changes the runner waits for all processes of the agent UID to stop, then wipes its private home before starting the next harness. The sandbox needs an isolated PID namespace and must allow the root-owned runner helper to switch UIDs. A failed reset aborts the next turn. Arbitrary code can still copy a secret into the group-writable workspace, transform it to evade redaction, or send it over the network. Only use personal secrets with trusted workspaces and participants.

Slack data access uses the workspace bot and validates the linked principal and the permitted audience; delivery still uses the session's original destination. System/unlinked turns on account-based gateway deployments require a service model credential; that access does not grant personal MCP tools. Review-trigger attribution for non-owner PRs and end-to-end product-dev verification remain open.

On upgrade, only unfinished legacy turns with a linked Slack author matching the persisted actor retain that actor. Legacy teammate commands stored the thread owner, not the author. Legacy web messages lack a persisted human-author marker and cannot be distinguished reliably from automatic PR-review wakes. Both remain unprivileged rather than inheriting the owner's credentials. Finished legacy runs are not rewritten.
