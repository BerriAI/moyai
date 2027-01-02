# Platform gap closure plan — December 2026

Four gaps, each mapped against what exists in this repo today, with phased workstreams and the concrete code anchors to build from. Sequencing note at the end.

## Gap 1 — Image catalogue (per-team containers, governed, agent-buildable)

### Current state

- One deployment-wide sandbox image: `MOYAI_SANDBOX_IMAGE` overrides everything (`packages/server/src/runtime/opensandbox.ts:453`, `packages/server/src/config.ts:141`, `charts/moyai/templates/_helpers.tpl:32`).
- Blueprints are static code constants (`packages/shared/src/catalog.ts:161-193`); both ship `imageRef: "moyai-sandbox:v2"`. Env overrides cover resources, idle timeouts, and prepare commands — not `imageRef`.
- `GET /api/blueprints` (`packages/server/src/routes/catalog.ts:30`) lists the two static blueprints; there is no DB table, no admin CRUD, no UI, and nothing ties teams to images.
- Nothing produces images: checkpoints are workspace tarballs (`runtime/checkpoint-postgres.ts`), not image commits. Custom images are a manual Dockerfile-extend operator workflow (`README.md:120-130`).
- Warm slots already key on a `compatibility` hash of the creation spec including the image (`opensandbox.ts:323`), so multiple concurrent image variants are already safe for the pool machinery.

### Plan

**Phase 1 — DB-backed governed catalogue.** Move blueprints/images into a table (migration via the existing `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` bootstrap pattern in `db/schema.ts`). Admin CRUD under `/api/admin/images` following the `routes/settings.ts` admin-gate pattern; keep `GET /api/blueprints` as the read path. Single load point to change: `runtime/lifecycle.ts:375` (blueprint map construction). Each entry: image ref, display name, enabled flag, resource profile, prepare commands. Demote the global `sandboxImage` short-circuit at `opensandbox.ts:453` to a fallback. Governance mirrors the `disabled_harnesses` pattern: admin-only publish/disable, never allow disabling every image.

**Phase 2 — per-team image assignment.** A `team_image_policies` mapping (teamId → allowed image ids + default). `teamId` already flows into session creation (`routes/sessions.ts:207`); resolve the image in `lifecycle.ts getBlueprint()`. UI: extend the admin Teams page (`packages/web/src/components/Settings.tsx`) into a team × image matrix. The prepull DaemonSet (`charts/moyai/templates/sandbox-image-prepull.yaml`) learns the dynamic image list (serve it from the catalogue API).

**Phase 3 — agents build on top of images.** Snapshot-to-image: a "bake" action that runs a catalogue entry's Dockerfile/prepare steps in a build job (BuildKit) or commits a prepared sandbox, pushes to the deployment registry, and registers the result as a *draft* catalogue entry pending admin approval — that's the governance gate for agent-built images. The compatibility hash + generation-scoped warm pools already isolate variants; prepull picks new images up from Phase 2.

## Gap 2 — Team workspaces (team sees team agents; manager overview; RBAC visibility)

### Current state

- Session visibility is strictly owner-only: `store.listSessions(user.id, ...)` (`routes/sessions.ts:91`), reads reject non-owners, and the sessions MCP tools are owner-scoped (`routes/session-lookup.ts:83`). No team-based query exists in the store.
- Sessions **do** carry `teamId` (`db/schema.ts:8`, set at creation from the user) but it is only used for gateway attribution headers — never for access control or listing.
- Admin team view is aliases + member counts only (`routes/settings.ts:74-85`). No workspaces concept anywhere.
- RBAC is `admin | member` (`packages/shared/src/accounts.ts:1`), gated ad-hoc per route; roles never reach harness/session behavior. Bots and automations have `ownerId` but no `teamId`.

### Plan

**Phase 1 — team-visible sessions and agents.** Add a team-scoped `listSessions` variant in `db/store.ts` (sessions already carry `teamId`), expose `GET /api/team/sessions` next to `routes/sessions.ts:91`, read-only, behind an admin toggle (settings-KV, default off for privacy). Web: a "Team" section in the sidebar/sessions list. Add `teamId` to bots and automations (schema migration) so "the agents my team uses" is answerable; team-scope the bot listing that is currently global (`routes/bots.ts:42`).

**Phase 2 — manager overview.** Extend `GET /api/admin/teams` with activity: session counts, active sandboxes, harness/model mix (all derivable from sessions + runs by `teamId`). A Workspaces page for admins built on the existing `TeamsSettings` anchor in `Settings.tsx`. Introduce a `manager` role (third `UserRole`) whose scope is read access to their own team's overview without full admin.

**Phase 3 — RBAC surfaced into harnesses.** Extend the static capability table (`Settings.tsx:232-243`) to render real role capabilities; inject the user's role and team into session context/env at dispatch (`runtime/lifecycle.ts`) so harnesses and MCP tools can reflect it; per-role session permissions (e.g. managers may read teammates' transcripts when the team toggle is on).

## Gap 3 — Governance across the org (harness control per team/user/key)

### Current state

- The only harness governance is one org-wide `disabled_harnesses` settings key (`harness-policy.ts`), enforced at session create, new turn, dispatch/recovery, and harness switch (`runtime/lifecycle.ts:831,991,1882,2006,2011,2057,2744`), filtered out of pickers via `GET /api/harnesses`, with an admin UI panel.
- No per-team, per-user, or per-key harness or model restriction exists in Moyai. `team-aliases.ts` is display-only; `rate-limits.ts` is per-user request buckets.
- Model governance is effectively delegated to LiteLLM in OIDC mode: each run gets a per-user credential carrying `user_id`/`team_id` through the gateway relay, so model access = that user's LiteLLM grant. Password mode uses one shared key with zero scoping. LiteLLM never sees the harness except as an attribution header.

### Plan

**Phase 1 — per-team harness policy.** A `team_harness_policies` settings key (teamId → disabled harness ids, optional default harness). Widen `assertHarnessEnabled(store, harnessId)` to `(store, harnessId, { userId, teamId })` — every lifecycle call site above already has the actor in scope — and make `GET /api/harnesses` and `resolveSessionDefaults` team-aware. UI: team × harness matrix on the existing Agents settings panel. Keep the "never disable everything" invariant per team.

**Phase 2 — per-user overrides.** Same policy shape keyed by userId, merged over the team policy (most restrictive wins). Covers contractors/exceptions without new infra.

**Phase 3 — key-level and gateway-side.** Model allowlists stay in LiteLLM (team/key model lists) — the right place, since Moyai already resolves per-user grants. Add a read-through in the Moyai admin UI showing the *effective* policy per team (harness from Moyai, models from LiteLLM) so admins have one pane. Since `harnessId` already flows in attribution headers to the gateway, LiteLLM-side harness enforcement per key becomes possible later without Moyai changes.

## Gap 4 — Dynamic infra controls (egress, on-demand) for AWS/mainframe deployments

### Current state

- Sandboxes get ordinary pod/microVM networking. The chart's opt-in NetworkPolicy ends in a catch-all allow-all egress rule (`charts/moyai/templates/networkpolicy.yaml:81`). `docs/deploy.md:162` delegates egress restriction entirely to the operator.
- LLM/MCP traffic *does* flow through the control plane (`routes/gateway-relay.ts`) — an existing enforcement point. General traffic (git, npm, curl) leaves the sandbox directly; no proxy env is injected.
- One existing allowlist pattern: `MOYAI_ALLOWED_CHECKPOINT_ORIGINS`, enforced runner-side, checkpoints only.
- On-demand already half-exists: per-blueprint warm pools with demand tracking (`runtime/warm-slots.ts`), and idle timeout 0 = checkpoint-to-S3 and release, restore on next turn. Missing: scheduled/zero floors, per-team pools, any AWS-specific automation.

### Plan

**Phase 1 — egress policy as a first-class setting.** Add an `egress` field to blueprints (and a per-team override): `open | allowlist | isolated`, with domain/CIDR lists. Enforce in layers: (a) render real NetworkPolicy egress rules per blueprint in the chart, replacing the catch-all; (b) inject `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` into `creationSpec()` (`opensandbox.ts:466-483`) pointing at a small egress proxy deployment for domain-level filtering (CIDR-only NetworkPolicies can't do domains); (c) keep gateway-relay as the already-policed path for model/MCP traffic. `isolated` mode = DNS + Moyai server + checkpoint bucket only, which is the mainframe/regulated posture.

**Phase 2 — turn it on demand.** Admin API + UI toggle to flip a team's or session's egress mode live (new sandboxes pick it up immediately; running ones are flagged for restart-on-next-turn, since NetworkPolicy edits apply live but proxy env doesn't). Scheduled warm-pool floors (scale `warmPoolMin` to 0 off-hours) and per-team warm pools, building on the existing demand tracker. On AWS this composes with the already-assumed Karpenter NodePools for true node scale-to-zero; document that path in `docs/deploy.md`.

## Sequencing

1. **Shared plumbing first:** Gap 3 Phase 1 and Gap 2 Phase 1 both ride on the same two primitives — team-keyed policy entries in the settings KV and `teamId` that already exists on sessions/users. Do these first; they are small and unblock the UI story ("I'm in a team, I can see what my team uses, and my admin controls which harnesses we get").
2. **Image catalogue Phase 1–2** next: it converts hardcoded blueprints into the governed entity that both per-team containers and egress-per-blueprint (Gap 4) hang off.
3. **Egress Phase 1** follows the catalogue, since policy attaches to blueprints/teams.
4. **Long poles** (agent-built images, manager role + RBAC-in-harness, on-demand toggles) land after the entities exist.
