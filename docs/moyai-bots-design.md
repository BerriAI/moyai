# Moyai Bots

Status: architecture target with bot administration, the web execution API, and
bot chat implemented on the working branch, November 28, 2026. Transport and
remaining parity work are in progress.
Baseline inspected: `BerriAI/moyai` main at
`3c40addcef8bdb3a7a4e1ce3d6a8c381c8fb22aa`.

This document defines the target, not a claim that Moyai has shipped it. Tin's
reference is Devin's Bots product, including the supplied Bots list, General,
Sharing, and Slack screenshots. Research includes a direct conversation with
Devin and the official documentation linked below.

## Implementation checkpoint

The working branch now has persistent bot identities, encrypted instructions,
idempotent creation, independent use/configure/share permissions, attributed
change history, optimistic revision checks, and pause/archive controls. The
actual React application has a Bots destination, multiple-bot inventory, General
settings, and Sharing. It uses the existing authenticated API, shared controls,
generated client, SQLAlchemy, and native migration mechanism.

The administration flow has been exercised on actual local baseline and changed
Moyai applications, including independent user sign-ins and immediate access
revocation. Supplementary tests cover canonical identity, UI draft preservation,
stale edits, and responsive layout. These checks do not establish bot chat,
resource-grant execution, managed child sessions, Slack, or full feature parity.

Connection grants now refer to exact native or canonical accounts and preserve
the giver's admitted identity and source authority. They store restrictions and
references, not copied credentials. Configurers manage connections. A member with
**Can use** can also grant one private, built-in provider account they own from
**Sharing → What it can access**. Bot members can see the account label and
who granted it. This grants read access to the bot. Future
web inputs, scheduled runs, and requests from authorized peer bots can use it.
A direct Slack input cannot use this grant. People may still see information
already saved in shared history or returned by an authorized peer.

Adding personal access does not change work already admitted, including a
parked question or its continuation. Send a fresh message to use the account.
Custom MCP servers and personal model gateway keys are ineligible for member
self-consent. The existing connection and provider policies still apply.
The giver can withdraw access in **Bots → Connections you’ve given** even after losing
bot membership; the receipt then shows a bot ID instead of a private bot name.
Revocation cannot erase results already saved. Sharing → What it can access displays provenance,
effective limits, and unavailable access. Account changes require a new grant;
regranting does not restore previously captured execution references.

No bot is represented by an impersonated human account. Creation records the
creator's billing authority without creating a session. Opening chat creates a
bot-owned coordinator; attributed inputs, approval resumes, and delegated children
use existing TurnAdmission and Temporal workflows with sealed bot authority.
The sender, resource giver, and payer remain distinct. Exact connection grants
are revalidated during execution and publication. Bot memory uses the existing
Harness store, partitioned by bot, audience, and resource generations.

The web API can now open a conversation and submit a bot message. A live local
check with the configured development model saved memory, recalled it under a
separate sign-in, kept another bot isolated, and attributed inference to the
creator. The Bots inventory opens the existing Conversation interface with
bot-specific submission and settings navigation. Direct session links retain
bot context, shared users can open and reply to managed child conversations, and paused/archive
states disable new input without discarding drafts. Personal model, account,
skill and goal controls are not exposed in the bot composer. Standalone
personal-secret, skill-management and automation tools are excluded until they
have explicit bot-owned admission. The independent bot controls and four-step
Slack setup remain required work.

The current web policy lets bot users stop its work; approval responses retain
the original sender. Membership or lifecycle changes invalidate captured work.
These are Moyai policies where Devin's documentation does not settle the detail.
Bot input is queued while work is running. Human child follow-ups use a dedicated
bot admission route, preserve their sender and the original delegation report,
and cannot cross bot, audience, or runtime generations. Unified history detail
reads recheck bot use permission, while ordinary listings and search omit bot
sessions and ordinary rename/move/pin controls are unavailable. Live steering
still needs bot-specific controls. Recycle, bot-owned
automations/secrets, usage limits, and Slack audience admission remain unfinished.

Archiving is separate from configuration: the current controls reserve it for
the creator. Organization-wide management without conversation access remains
on the administrative parity inventory. Preventing self-escalation through the
sharing form is a Moyai policy; Devin's public docs do not specify self-grants.

## Product contract

A bot is a persistent teammate that owns an outcome. It has a stable identity,
one primary conversation, its own memory and resource grants, and a collection
of sessions it starts and follows. A bot is private to its creator initially.
It can subsequently be shared, connected to its own Slack app, and enabled for
other people to interact with.

The Bots tab is a first-class destination alongside ordinary sessions. It lists
multiple named bots with an avatar, latest message, activity state, and attention
indicator. Opening a bot shows its conversation and the work it owns. Opening
settings changes the settings scope to that bot; it does not edit the user's
global settings.

Do not implement this as a renamed conversation or a second agent runtime.
Bot identity must survive replacing its coordinator session. Sharing the bot,
granting it an account, and allowing a Slack sender to message it are distinct
operations.

## Reference behavior

Devin's documented model includes a central chat, managed child sessions,
automations, an attention inbox, persistent memory, and bot-held access. Its
settings distinguish instructions from learned memory and distinguish the
coordinator's mode from its child sessions' default mode. Archive, recycle,
and delete have different effects. [D1]

Sharing grants three independent permissions: use, configure, and share.
Use includes reading the existing conversation, memory, and managed sessions.
Configure and share do not imply use. Resource grants remain attributable to
their giver and cannot exceed the giver's current access. A private bot may
acquire its creator's resources without a new prompt, but each acquisition is
still a recorded grant. A shared bot requests approval for new personal access.
Bot-to-bot access can make an otherwise private bot reachable through a shared
bot, so that case must also stop implicit acquisition. [D2]

Each bot can have its own Slack app and mention handle. Slack setup separates
authorization, installation, channel selection, and who can message it.
Slack message-source policy includes people with bot access, organization
members, workspace members, and—with additional policy—external Slack users.
The allowed-channel setting is separate from sender authorization. [D3]

Connections and secrets belong to the bot, not whichever user happens to send
the latest message. Connections show their account and health. Personal grants
depend on the giver retaining access; a shared bot can instead use a dedicated
service account. Templates copy instructions without copying resources, memory,
or chat. Usage can be attributed across the coordinator and its children. [D4–D6]

Devin's All Bots page offers personal, shared, and archived inventory and
different presentations of owned sessions. These views are presentations of
the same underlying records, not separate execution systems. [D7]

## Screens and behavior

| Area | Moyai target |
| --- | --- |
| Bots | Create, search, open, and archive named bots; personal and shared inventories; latest message and current work. |
| General | Avatar/name, purpose, persistent instructions, creator, sharing summary, connected message channels, archive/recycle/delete. |
| Sharing → Who can use | People, groups, roles, and bots; independent use/configure/share permissions; access requests; message-source policy. |
| Sharing → What it can access | Every resource grant, giver, effective permissions, health, and revocation control; explicit bot-to-bot grants. |
| Sharing → Security profile | Reuse existing execution and connection restrictions; show effective policy. A profile cannot override a missing resource grant. |
| Slack | Authorize, install named app, choose channels, share; sender/channel policies; installation health, rename/reinstall/remove. |
| Connections | Bot-scoped MCP and provider accounts, account identity, inherited organization access, reconnect and removal. |
| Automations | Bot-owned schedules/event triggers, approval, status, pause/resume, occurrence history and next run. |
| Secrets | References to encrypted bot secrets and approved personal grants; never return secret values in list responses. |
| Environments | Moyai's existing execution environments, corresponding to Devin Outposts; show only environments actually supported by the installation. |
| Agent mode | Coordinator model and child model defaults, chosen from the existing model catalog. |
| Memory | Bot memory files, provenance, inspect/edit/forget controls, and visible update receipts; separate from instructions. |
| Usage limits | Bot and child usage together, configured caps, who pays, enforcement state, and reset time. |
| Pull requests | Existing PR integration filtered by bot ownership, with current status and links to originating sessions. |
| Analytics | Existing accounting and telemetry projected by bot, with owner/admin visibility where appropriate. |
| Needs you | Decisions, action approvals, grant requests, PR review requests, and reports; exact source run and action. |

iMessage appears in the reference and remains on the parity inventory. It needs
its own supported transport and account-linking design. A disabled placeholder
or Slack-only implementation does not establish iMessage parity.

Sharing from private to shared must preview what becomes reachable: historical
chat, memory, child sessions, existing grants, and transitive bot access. Provide
"Create a new bot from these instructions" when the creator wants the same role
without exposing history. Do not silently clear or migrate history.

The Slack page should follow the reference's four steps and distinguish
not connected, authorization required, awaiting admin approval, installed,
permission changed, and disconnected. Keep sender policy synchronized with
Sharing → Message sources.

## Architecture

```mermaid
flowchart LR
  Web[Bot chat and settings] --> Admission[Bot admission and policy]
  Slack[Signed Slack event] --> Inbox[Existing durable ingress]
  Inbox --> Admission
  Trigger[Existing automation occurrence] --> Admission
  Admission --> Bot[(Bot identity, ACL and grants)]
  Admission --> Turns[Existing TurnAdmission]
  Turns --> Temporal[Existing Temporal workflows]
  Temporal --> Agent[Existing Pydantic AI and Harness]
  Agent --> Children[Existing managed child sessions]
  Agent --> Tools[Existing authorized connector execution]
  Agent --> Memory[Harness bot memory namespace]
  Children --> Projection[Bot work and Needs you projections]
  Projection --> Web
  Projection --> Delivery[Existing durable Slack delivery]
```

### Reuse what already owns the behavior

| Concern | Existing module or maintained dependency | Required extension |
| --- | --- | --- |
| Agent execution | `agent.py`, Pydantic AI 2.55.0, Harness 0.55.0 | Bot context and coordinator instructions through capabilities; retain pinned versions initially. |
| Durable runs | `turn_admission.py`, `workflow.py`, `database.py`, Temporal | Bot admission provenance and current authorization checks. |
| Child sessions | `delegation.py`, `delegation_authority.py` | Persist bot ownership, carry admitted bot authority, expose work to permitted bot users. |
| Memory | Harness MemoryStore interface, `stores.py`, `product_memory_store.py` | Bot-scoped adapter and inspection; never alias the creator's personal library. |
| Schedules/events | `automations/` and Temporal schedules | Bot destination, ownership and occurrence authorization. No custom scheduler. |
| Connections/secrets | `product_connections.py`, `product_connector_execution.py`, existing secret broker | Revocable bot grants referring to existing resource identities; no duplicated token store. |
| Slack | Existing inbox/delivery, `product_slack.py`, Slack SDK/Bolt adapters | Multiple installation identities and bot admission; retain current durable receipts. |
| UI/API | React, shared shadcn/Radix, Pydantic → OpenAPI → hey-api | Bot views and generated contracts. No handwritten API payload types. |
| Storage | SQLAlchemy, PostgreSQL, native migration registry | Additive bot records and reviewed frozen expansions. |
| Tracing/accounting | `tracing.py`, existing OTel/Logfire and inference accounting | Bot identity and originating-request attributes, child linkage, aggregate usage. |

The SDKs should own tool loops, model calls, memory operation semantics, durable
execution, OAuth mechanics, and UI primitives. Moyai must own product identity,
authorization, audit provenance, quotas, and how users see the result. Those
are application rules, not an invitation to build another framework.

Do not add LangGraph, another job queue, a second workflow engine, a new vector
database, or a new authorization server just to introduce bots. Revisit a
dependency only when a measured requirement is not met by the current stack.
Retain existing OTel instrumentation rather than installing a competing tracing
pipeline; its model/token/session data can be consumed by the configured
observability backend. [E3]

### Small module interfaces

Use two product modules with distinct responsibilities:

* **Bot administration** manages identity, membership, resource grants,
  installation configuration, and versioned controls. Its interface returns
  typed bot views and uses optimistic revisions for changes.
* **Bot admission** accepts a normalized, attributed input and atomically
  returns the existing turn receipt. It hides sender authorization, bot state,
  quota reservation, grant resolution, duplicate receipts, and run ownership.

Web, Slack, and automation are real adapters at the admission seam. They should
not each reimplement permissions or construct executable RunScope values.
Storage stays an implementation detail. Add another abstraction only where
two concrete implementations genuinely differ.

### Keep four identities explicit

1. **Sender:** the person, Slack identity, automation, or bot that requested work.
2. **Executing bot:** the persistent identity whose permitted resources and
   budget govern the run.
3. **Resource grantor:** the account that supplied a particular sign-in, secret,
   repository, environment, session, or bot grant.
4. **Payer:** the billing identity the workspace setting names, independent of
   the resource grantor: the sender, or the creator where an administrator chose
   that.

Current `RunScope.actor_id` and `ProductGrant.user_id` assume requester-based
authority. A shared bot cannot safely be implemented by replacing the sender
with its creator or by copying the creator's token into ordinary session input.
Add a typed `BotExecutionAuthority` variant with bot, sender, owner/billing
identity, admission receipt, membership/message-source revision, and resource
grant references. Ordinary human sessions keep their current authority path.

A bot input is user-authored or generated according to its actual source.
Keep the real sender in message provenance. A model-generated assignment or
notification must never become a new human approval.

### Proposed persisted records

| Record | Purpose and constraints |
| --- | --- |
| Bot | Tenant, stable ID, creator, name/avatar, settings revision, authority revision, state, current coordinator session, model defaults. |
| Bot membership | Bot, subject type/ID, independent permission set, grantor and revision; unique subject per bot. |
| Bot resource grant | Bot, resource identity/type, giver, permitted scope, source revision, state and acquisition evidence. Store references, not copied credentials. |
| Bot session | Bot and existing session ID, coordinator/child role and parent; ownership persists after recycle. |
| Bot input | Original sender/source, external event or request key, destination, policy revision and immutable admission receipt. Unique tenant/installation/event identity. |
| Bot turn authority | Existing turn ID, admitted bot/input/settings identity, grant set and billing identity; immutable after admission. |
| Bot installation | Bot, provider, workspace/enterprise/app identity, encrypted secret references, installation state and revision. |
| Bot attention item | Typed projection or link to the existing question, effect approval, grant request, PR or report; avoid a second approval state machine. |

Use native migrations and frozen online expansions together. Bot-aware
authorization changes require a reviewed execution-protocol bump so older
workers cannot execute bot turns without the new checks. Schema expansion is
not permission to deploy incompatible workers.

## Security and lifecycle invariants

* Check bot membership or message-source permission before releasing bot data
  or admitting input. Organization administration alone need not reveal chat.
* Check the current giver's authority and the bot grant before each external
  operation, including on retries and child sessions. Revocation must fence
  pending and running work. It cannot undo an already confirmed external effect.
* Resolve resources from the bot's admitted grants, never the latest sender's
  ambient accounts. A private bot's implicit acquisition must still produce
  an auditable grant and obey organization policy.
* Treat any expanded audience—including broader Slack admission and reachable
  shared bots—as requiring shared-mode acquisition rules.
* Snapshot instructions for an admitted unit of work. Edits apply to new work.
  Access reductions apply immediately through live authorization. Do not restart
  an agent silently to apply an instruction change.
* Keep memory under bot identity and an appropriate resource-visibility scope.
  Recycling a coordinator retains bot memory. Revoking a resource must not leave
  its formerly authorized content available through an unscoped memory cache.
* Partition channel delivery from global bot context. A response to a Slack
  channel must respect the channel audience; allowing a sender to message the
  bot must not expose unrelated DMs, personal memory, or another channel's work.
* Store Slack inbox input before acknowledging. Deduplicate by installation and
  event identity; map outgoing replies to the exact originating thread. Use the
  existing outbox and uncertain-effect rules. Slack delivery is not exactly-once
  execution. [E1]
* Use Temporal's schedule and overlap policies; preserve occurrence receipts
  across retries. Do not create an in-process timer per bot. [E2]
* Charge coordinator and children to the bot's billing identity. Reserve budget
  before dispatch and reconcile with actual usage; parallel children must not
  independently spend the same remaining budget.
* Pause stops new work and revokes active execution authority at the next safe
  check. Archive additionally removes the bot from active inventory and disables
  message sources. Keep receipts and history; unarchive does not resurrect
  revoked access. Delete needs an explicit preview of data removed.

These are proposed Moyai semantics where the reference documentation is silent.
Do not describe them as observed Devin internals.

## Slack implementation decision

Use the official Slack Python SDK and its supported OAuth/installation
abstractions. Bolt's request verification and FastAPI adapter are candidates
for the transport seam; integrate them with the existing durable inbox instead
of replacing the coordinator or delivery system.

Distinct mention handles require distinct installed bot identities. A message
sent with a different display name is not equivalent. Prefer managed app
provisioning where Slack makes it available, otherwise support a reviewed
manifest plus installation flow for each bot. Inspect actual workspace/app
eligibility before promising automatic provisioning.

Slack documents `apps.manifest.create` with configuration-token requirements.
The managed permissions method has eligibility restrictions, only applies
before installation, and exposes coarser permissions than Moyai's bot ACL.
It therefore cannot replace application-side sender authorization. [E4–E6]
Slack explicitly reserves `managed_apps:install` for partners; ordinary developers
cannot request that scope. The supported fallback must retain each bot's actual
app identity and individual OAuth installation, rather than imply automatic
managed-app authorization is available. [E7]

Route verified events by enterprise/workspace/app installation identity.
Do not select a bot from user-controlled display text. Tokens, signing secrets,
OAuth state, and refreshes use existing encrypted host-side storage; no agent
or browser receives them.

## Acceptance tests

| Scenario | Required result |
| --- | --- |
| Two private bots | Distinct identities, settings, chats, memory and child ownership after reload and restart. |
| Private-to-shared | Preview existing exposure; after confirmation another permitted user can use the same bot without gaining configure/share permission. |
| Independent ACLs | Configure-only and share-only users cannot read chat or memory; ordinary members cannot enumerate private bot contents. |
| Sender/account separation | Two users receive work through the same bot grant set; neither person's ungranted personal account is loaded. |
| Revocation | Remove a grant while work is queued/running; subsequent tool activity is refused, including in children and retries. |
| Slack | Allowed DM and mention reach the correct bot; an excluded sender is refused; replies remain in the source thread. |
| Slack isolation | Two bot apps in one workspace never cross-route. A duplicate event creates no second turn or external effect. |
| Slack audience | Broad sender access does not grant web-history access or leak another conversation into a channel. |
| Child work | A bot delegates to a real child session/computer, tracks its PR, and surfaces a review item with the real session link. |
| Memory | Save a correction, inspect it, recycle, use it in later work, then forget it without automatic resurrection. |
| Automation | Create an approved weekday schedule, observe an occurrence, pause it, and verify no new runs; replayed events retain deduplication identity. |
| Lifecycle | Pause/archive during active work; retain readable history and honest effect outcomes; unarchive does not silently restore removed grants. |
| Limits | Parallel children cannot overspend an atomically reserved bot cap; usage includes the coordinator and children. |
| Bot-to-bot | Approved reachability permits read/message, not reconfiguration; sharing previews transitive exposure; archive revokes links. |
| Templates | Copy instructions into a new private bot without copying accounts, secrets, history or memory. |
| Responsive UI | Real application at 1440, 768 and 320px, keyboard navigation, dialog focus, stale response rejection and permission-loss clearing. |

For every implementation PR, deploy the actual baseline and final Moyai
revisions locally and exercise the same scenario through UI or service
endpoints. Model-dependent claims require the configured real gateway/model.
Fixtures supplement that proof. Include real recording, screenshot, exact
revisions and repeatable run steps. Use disposable data and approved E2E
credentials; no production database or Temporal access.

## Delivery sequence

1. **Identity, sharing and grants:** tables, independent ACLs, input provenance,
   typed contracts and version fences. Include private-to-shared transitions
   and negative authorization tests before exposing bot execution.
2. **Persistent chat and child work:** bot admission over current runtime,
   scoped memory, coordinator/child ownership, revocation, lifecycle and budgets.
3. **Bots and settings UI:** dedicated inventory and the reference's settings
   structure, using the generated client and existing controls; connect every
   displayed action to real capability/state.
4. **Slack:** per-bot installation lifecycle, exact identity routing,
   four-step onboarding, sender/channel controls and actual multi-user E2E.
5. **Ongoing work:** bot-owned schedules/events, Needs you, PR and usage
   projections, failure/retry/duplicate behavior.
6. **Remaining parity:** templates, bot-to-bot grants, additional All Bots
   views, environment sharing, and separately verified iMessage transport.

Each slice should be reviewable and demonstrable. None alone warrants a
"Devin feature parity" claim. Preserve the existing Your Dot and its Slack
history until an explicit, tested adoption path exists; do not automatically
share or re-parent its private history.

## Unknowns and explicit checks

Devin could not verify these through accessible live bot sessions and declined
to invent observations:

* exact mapping/order of separate Slack roots into the central chat;
* duplicate Slack-event handling;
* whether archive terminates already-running children;
* whether recycled chat history is reloaded;
* effects of every type of grant revocation on already-running children.
* whether a Slack-only sender gets any direct web access, can approve new
  resource grants, or can inspect a child session beyond its Slack replies.

Devin's follow-up confirms that shared children use the bot's grants, while
per-person PR authorship is an explicit exception. Broader Slack admission is
documented as a message source, not a bot share. Treating it as no direct web
access is a proposed Moyai policy, not a verified observation of Devin.

The docs support memory being separate from the current session and instructions
being loaded at session start; lifecycle details beyond that remain inferences.
The Moyai rules above make deliberate choices and require tests.

Slack managed-app eligibility, iMessage transport availability, and exact
cross-channel output policy are release qualification items. No production
changes or bot installations were performed during this research.

## Sources

Research date: November 28, 2026. Official documentation was read directly.
Devin's replies distinguish documentation from inference and supplied eight
candidate acceptance scenarios.

* [D1 — Devin Bots](https://docs.devin.ai/work-with-devin/bots)
* [D2 — Access and security](https://docs.devin.ai/work-with-devin/bots/access-and-security)
* [D3 — Slack](https://docs.devin.ai/work-with-devin/bots/slack)
* [D4 — Connections and secrets](https://docs.devin.ai/work-with-devin/bots/connections)
* [D5 — Usage limits](https://docs.devin.ai/work-with-devin/bots/usage-limits)
* [D6 — Templates](https://docs.devin.ai/work-with-devin/bots/templates)
* [D7 — All Bots](https://docs.devin.ai/work-with-devin/bots/all-bots)
* [D8 — Direct research conversation](https://berriaillm.slack.com/archives/D0BE86AKHNW/p1795899044819059)
* [E1 — Slack Events API](https://docs.slack.dev/apis/events-api/)
* [E2 — Temporal schedules](https://docs.temporal.io/schedule)
* [E3 — Langfuse observability](https://langfuse.com/docs/observability/overview)
* [E4 — Slack app manifests](https://docs.slack.dev/reference/methods/apps.manifest.create/)
* [E5 — Managed app permissions](https://docs.slack.dev/reference/methods/apps.managed.permissions.set/)
* [E6 — Bolt for Python OAuth](https://docs.slack.dev/tools/bolt-python/concepts/authenticating-oauth/)
* [E7 — Managed app installation scope](https://docs.slack.dev/reference/scopes/managed_apps.install/)

Code evidence: `docs/architecture.md`, `docs/personal-dot.md`,
`native/src/moyai/{contracts,product_identity,turn_admission,database,agent,delegation,delegation_authority,product_connections,product_connector_execution,product_memory_store,stores,product_slack,tracing}.py`,
`native/src/moyai/automations/`, `native/web/main.tsx`,
`app/native_contract.py`, and the repository's UI/type-safety skills.
