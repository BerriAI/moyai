# Custom roles and permissions

## Why

Moyai shipped with two fixed roles. **Admin** could do everything and **Member** could do
almost nothing administrative, so real organizations could not express jobs in between:
an IT owner who manages the Slack and
GitHub connections but not users, or an analyst who sees workspace-wide usage. The
Roles & permissions page was also a static picture that drifted from the actual product
surface. This design makes every admin surface an explicit permission, keeps Admin and
Member as built-in roles, and lets admins define custom roles that grant any subset of
those permissions.

## Permission catalog

Permissions are a fixed catalog in `@moyai/shared` (`packages/shared/src/roles.ts`), so
server gates, the API, and the UI all speak the same ids. Baseline permissions are what
membership itself means; every role has them and they cannot be revoked.

| Permission | Grants | Baseline |
| --- | --- | --- |
| `sessions.start` | Start sessions and chat with bots | yes |
| `models.use` | Use the team's LiteLLM models and MCP tools | yes |
| `bots.create` | Create bots and automations | yes |
| `team.view` | See their team and its members | yes |
| `users.manage` | Add, edit, disable, and remove users whose role grants nothing the caller lacks | no |
| `roles.manage` | Create custom roles and change anyone's role | no |
| `teams.manage` | Rename teams with display aliases | no |
| `usage.view-all` | See usage and spend across the whole workspace | no |
| `harnesses.manage` | Choose which coding agents are available | no |
| `defaults.manage` | Set the default harness and model for new sessions | no |
| `sso.manage` | Configure single sign-on | no |
| `gateway.manage` | Configure the AI Gateway connection | no |
| `slack.manage` | Connect and manage the Slack workspace | no |
| `github.manage` | Configure the GitHub connection | no |
| `cloud.manage` | Configure cloud access (workload identity) | no |

## Roles

- **Admin** and **Member** stay built in and immutable: Admin holds every permission,
  Member holds the baseline. Existing deployments keep working unchanged, including
  first-admin bootstrap, LiteLLM `proxy_admin` mapping, and the last-reachable-admin
  guard.
- **Custom roles** are stored in the existing `app_settings` table under the
  `custom_roles` key (same pattern as team aliases and harness policy — no schema
  migration). Each has a generated `role-<slug>` id, a name, an optional description,
  and a set of granted permissions. A user's `role` column now holds either a built-in
  role or a custom role id.

## Enforcement

- `AuthUser` carries resolved `permissions`. The directory attaches them when it
  resolves an identity (`Accounts.resolve` / `identify`): built-in roles resolve
  statically, custom roles read the stored definitions. Session cookies in
  non-directory modes only ever contain built-in roles.
- Route gates call the synchronous `can(user, permission)` from
  `packages/server/src/auth/roles.ts`. When permissions are missing on a legacy
  identity, `can` falls back to the built-in mapping and unknown roles fail closed to
  the baseline.
- Every `/api/admin/*` route maps to one permission (`adminRoutePermission`). A new
  admin route that forgets to register a mapping fails closed to requiring the Admin
  role.

## Safety invariants

1. **Admins stay sovereign.** Only an Admin can grant or revoke the Admin role, or
   edit, disable, or remove a user who holds it.
2. **Authority never exceeds the caller.** Managing a user (edit, password, disable,
   remove) or assigning a role requires that the target role grant nothing the caller
   lacks, so `users.manage` can never capture — and `roles.manage` can never hand out —
   an account more privileged than the caller's own. These checks run under the
   directory lock, so they cannot race a concurrent role change.
3. **Duties are split.** `roles.manage` creates roles and changes anyone's role (and
   can open the Users page to do it); every other user mutation needs `users.manage`.
   Creating a custom role can only grant permissions the caller holds, and editing one
   validates the permissions the edit adds or removes against the caller's.
4. **The last admin survives.** The existing keep-one-reachable-admin guard now
   triggers on any role change away from Admin, not just a demotion to Member.
5. **Roles can't dangle.** Assigning a role validates it exists (under the same lock,
   so it cannot race a removal); deleting a custom role is rejected while anyone holds
   it, and — like editing — requires the caller to hold the permissions it grants. If a
   stored role id ever fails to resolve, the user falls back to baseline permissions.

## API

- `GET /api/settings/roles` — every signed-in directory user can read the role
  definitions (the Roles & permissions page is visible to members).
- `POST /api/admin/roles`, `PATCH /api/admin/roles/:id`, `DELETE /api/admin/roles/:id`
  — custom-role management, gated on `roles.manage` plus the subset rule above.
- `GET /api/me` now returns the caller's resolved `permissions`, which the web app uses
  to decide which settings surfaces to show.

## UI

- **Settings → People & access → Roles & permissions** renders the live catalog as a matrix with one
  column per role, a **New role** button, and edit/remove actions on custom roles.
- **Settings → People & access → Users** lists custom roles in the role picker alongside Admin and
  Member.
- The settings navigation and panels gate on permissions instead of `role === "admin"`,
  so a custom role sees exactly the admin pages it can use. Under **Connections**, the
  GitHub and Slack workspace apps follow `github.manage` and `slack.manage`.
- Admin surfaces without a mapped permission (organization instructions, session
  execution, telemetry, PostHog, GitLab, Microsoft Teams, and 1Password workspace apps)
  stay Admin-only: unmapped `/api/admin/*` routes fail closed.

## Out of scope (deliberately)

- Per-team or per-resource scoping of permissions (a role applies workspace-wide).
- Syncing custom roles from the identity provider; SSO still maps people to Member and
  admins assign roles in Moyai.
- Gating the baseline surface (starting sessions, using models) per role.
