# Per-turn credential broker

A session owns the workspace and reply destination. A run owns execution authority. Web admission uses the authenticated user; Slack admission uses the verified message author's linked Moyai account. An unlinked participant in an eligible thread is prompted to link and can run without personal credentials. An automation's task turn acts as its stored creator and holds the credentials of the creator's own turn; see [Automation credentials](automation-credentials.md). A message the owner's own turn sends to another of their top-level sessions, or to their own bot's chat, starts a turn there as the owner. A message from that turn to an automation run, a task or another session's child would start without the owner's access, so `send_message` refuses it before starting and names the route that keeps access; `allowWithoutOwnerAccess` sends it anyway, still without access. Other automatic turns, including PR-review wakes, have no personal credentials. Web session access remains owner-only.

## Architecture

`packages/server/src/credentials/broker.ts` assembles the credential and context bundle for each turn. It gives the runner workspace files, environment entries and scoped capabilities. `grants.ts` holds the shared principal and live-run checks. Provider-specific rules live in `github.ts` (repository context, Git relays and PR handoffs), `gateway.ts` (model and MCP access), `slack.ts` (Slack tools and reply mode), and `personal-secrets.ts` (encrypted secret storage for people and bots), all under `packages/server/src/credentials/`.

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
- The automation principal comes from the stored automation record, never webhook data or an agent-supplied user ID. The broker checks that the creator still owns the automation and is active in the run's team (`runPrincipal` in `grants.ts`). Only the admitted task turn qualifies: a later wake or result notification in the same session has no principal. That turn gets the creator's personal secrets, GitHub access, Slack tools, skills, image generation and additional-model credentials, as the creator's own turn would. Every run-scoped grant rechecks the automation, creator and team on each request (`activeCredentialGrant`), so losing the automation, the account or the team ends the creator's access mid-run. Automation inference uses the service model credential. An automation that runs a bot stays on the bot's policy: its current tool selection for MCP, the bot's own secrets, and none of the creator's other credentials.
- The Git read relay accepts only upload-pack; upstream installation fallback is contents-read. The PR tool verifies the checkout and passes a sealed capability, not the linked GitHub token, to the runner. The server checks the run binding and current GitHub permissions, rejects the default branch, and accepts a single receive-pack update to the specified branch and commit. It consumes the write capability before forwarding the update. Until the capability expires, it can also read that one repository, so Git can ask which commits the remote already has and send only new objects.
- Handoffs bind the original requester and repository, checkout path, branch, head SHA and base. The requester must author the exact approval command in a new turn. An atomic consume prevents retrying the same approval. Failed writes require a new request. Ordinary turns keep their own authority.
- Personal secrets are encrypted with associated data binding them to the user. Settings exposes only names. A bot's own secrets use the same storage and redaction, bound to the bot instead. Only its owner can list or change them, and `secretsBot` in `grants.ts` decides which turns hold them. The current harness gets values as `MOYAI_SECRET_<NAME>`. Known values are redacted from complete events, and text and thought deltas are suppressed on secret-bearing turns so split values do not enter the activity stream.

## Residual risk

### Runner filesystem trust boundary

| Surface | Boundary in the isolated sandbox |
| --- | --- |
| Checkout Git (status, diffs, repository inspection and checkpoint index discovery) | Runs as UID 1001. A checkout-specific `safe.directory` permits runner-owned worktrees only at this lower privilege. Config-triggered subprocesses are included in the UID reset. System and global Git configs are disabled for runner-initiated checkout commands. |
| Git push and shallow metadata | The runner initializes a fresh, runner-private bare repository without templates, external hooks or global/system Git config. It uses the checkout object database as data, not the checkout config. UID 1001 reads shallow metadata from a bounded regular file without following a leaf symlink; the runner accepts only object IDs. Patch generation uses a separate bare repository readable by UID 1001, and no privileged command subsequently uses it. |
| Checkpoints and injected workspace files | Archive creation and extraction access the workspace as UID 1001. The runner keeps upload/download scratch private and pipes archive bytes across the UID boundary. Server-supplied workspace files are written as UID 1001. Restore markers are created exclusively with runner-only permissions. |
| Attachments, captures and workspace metadata | An attachment must be a checked regular file, not a symlink or hard link. File previews pin the containing workspace directory and do not follow leaf symlinks. The advisory repository catalog uses the same containment and a bounded read; authority is rechecked by the server. Captures are stored outside the workspace under a private desktop directory. |
| Setup, credentials and helper executables | ACP harnesses and workspace preparation scripts execute as UID 1001. Generated scripts, Git configuration, lease files and staged skills are in fresh runner-owned directories with group read/traverse, not group write. Desktop and media tools use runner-private profiles and scratch, not workspace configuration. The desktop browser that the agent drives runs as UID 1003 with its own private home, so it cannot read files that only the runner can. It stays open when the agent UID is reset for the same principal. |

Without UID isolation, these process and filesystem boundaries are not available: runner and agent share the same UID.

Non-owner participants cannot use orchestration. Its write tools create or steer sessions and schedule wakes relative to the caller session; granting them to a participant requires separating that authority from the shared thread owner's session. Session lookup still queries the linked run initiator's own sessions.

The workspace persists by design. In the sandbox image the runner uses UID 1000 and the harness uses UID 1001. On principal changes the runner waits for all processes of the agent UID to stop, then wipes its private home before starting the next harness. It also closes the desktop, stops every process of the browser UID and wipes that home. The sandbox needs an isolated PID namespace and must allow the root-owned runner helper to switch UIDs. A failed reset aborts the next turn. Arbitrary code can still copy a secret into the group-writable workspace, transform it to evade redaction, or send it over the network. Only use personal secrets with trusted workspaces and participants.

Slack data access uses the workspace bot and validates the linked principal and the permitted audience; delivery still uses the session's original destination. System/unlinked turns on account-based gateway deployments require a service model credential; that access does not grant personal MCP tools. Review-trigger attribution for non-owner PRs and end-to-end product-dev verification remain open.

An enabled automation without a bot acts with its creator's credentials while the creator is absent: MCP tools, personal secrets, GitHub, Slack, skills and image generation. Webhook data, GitHub event text and connector results can contain adversarial instructions, and they reach a turn that holds those credentials. Use a bot with a minimal tool selection for unattended work on untrusted input; a bot's automation gets only the MCP tools the bot selects and the secrets saved on the bot, plus GitHub as the Moyai GitHub App, or its owner's GitHub account when the bot is set to that and a schedule started the run. Revocation stops subsequent calls, not a call already accepted upstream or data already returned to the workspace.

On upgrade, only unfinished legacy turns with a linked Slack author matching the persisted actor retain that actor. Legacy teammate commands stored the thread owner, not the author. Legacy web messages lack a persisted human-author marker and cannot be distinguished reliably from automatic PR-review wakes. Both remain unprivileged rather than inheriting the owner's credentials. Finished legacy runs are not rewritten. If an unattributed system run is as old as or older than the first linked human run, the broker cannot verify the original requester and denies original-requester PR operations.
