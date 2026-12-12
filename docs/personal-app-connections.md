# Personal app connections

Open **Settings → Connections → Your apps**,
choose **Connect**, and approve the provider's consent screen. Select the account
in a private chat. Users do not register developer apps or paste tokens.

Each provider has one deployment-owned app registration, reused by every user.
Each person receives a separate grant and encrypted tokens. For GitHub, the
operator chooses a GitHub App or a classic OAuth App. Both open pull requests
as the person who authorized Moyai.

## Existing services

| Provider | Shared app configuration | Callback |
| --- | --- | --- |
| GitHub | `GITHUB_USER_APP_CLIENT_ID` and `GITHUB_USER_APP_CLIENT_SECRET` for a GitHub App, or `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET` for a classic OAuth App | `/oauth/github/callback` |
| GitLab | `GITLAB_OAUTH_CLIENT_ID` and `GITLAB_OAUTH_CLIENT_SECRET` for an OAuth application on `GITLAB_OAUTH_BASE_URL` (`https://gitlab.com` unless set) | `/oauth/gitlab/callback` |
| Slack | Existing Personal Slack service and `SLACK_CLIENT_ID` / `SLACK_CLIENT_SECRET` | Existing `/oauth/slack/callback` |

Linear and Notion are not built-in accounts: the gateway's MCP servers provide
them. GitHub uses the selected personal registration and the existing GitHub
capability for repository, commit, issue and PR tools. The encrypted `github_app` registration and `GITHUB_CLIENT_ID` /
`GITHUB_CLIENT_SECRET` remain separate installation-based configuration for
organization workflows. They are never a fallback for personal consent.

Slack's existing Personal Slack component is also shown in Your apps. Its
storage, scopes, callback, renewal, account selection, and tools remain in the
existing service. This feature does not add a Slack MCP app or parallel Slack
token store.

Personal apps use the individual work-account sign-in;
shared-password identities cannot authorize personal apps.

## One-time operator setup

Use `PUBLIC_URL` (or the deployment's existing public-URL alias) plus each callback
path above, including any application path prefix. Reuse a Moyai-owned app.
Only an operator creates a registration if none exists. Provider workspace or
organization restrictions can still require an administrator's approval.

Both GitHub registration types use S256 PKCE.

**GitHub App.** Install the app once in the organization. For branch pushes
and pull requests, grant repository **Contents** and **Pull requests** read
and write access. GitHub includes **Metadata** read access. Select the
repositories users should be able to work in. With **All repositories**,
each user's existing repository permissions still apply. Register the
deployment's `/oauth/github/callback` as a user authorization callback and
configure the `GITHUB_USER_APP_` client pair from the same registration.
Each person clicks **Connect** and authorizes the app once. Moyai verifies the
authenticated GitHub account and uses its user access token for personal tools.
GitHub enforces the installation's repository selection and permissions on
each request. Expiring tokens renew through the same app registration.

**Classic OAuth App.** GitHub requests `repo read:org`. `repo` grants broad
read/write access across public and private repositories the person can
authorize; it does not offer a repository picker or bypass organization OAuth
approval and SSO restrictions. It does not grant the separate `workflow` scope
for editing GitHub Actions workflows.

Register or reuse one classic OAuth App for the deployment. Configure its
homepage and exact callback using the deployment URL, and store its client pair
under `GITHUB_OAUTH_CLIENT_ID` / `GITHUB_OAUTH_CLIENT_SECRET`. Users only click
Connect; they never create an app. A local test registration can use a loopback
callback and should remain separate from production.

**GitLab.** Register one OAuth application on the GitLab people use: an
instance-wide application in the Admin area of a self-managed GitLab, or a group
application on gitlab.com. Make it confidential, give it the deployment's
`/oauth/gitlab/callback` as its redirect URI and the scopes `read_user`,
`write_repository` and `mcp`, and store its application ID and secret as
`GITLAB_OAUTH_CLIENT_ID` / `GITLAB_OAUTH_CLIENT_SECRET`. For a self-managed GitLab
also set `GITLAB_OAUTH_BASE_URL` to its HTTPS origin, such as
`https://gitlab.example.com`; it must be reachable from the public internet, as
for the workspace's GitLab connection. A value that is not an HTTPS origin stops
the application from starting. Sign-in uses S256 PKCE. GitLab's access tokens expire
(after two hours unless the GitLab is set otherwise) and renew on the server. A
sign-in belongs to the application and the address it was made with: after
either changes, Settings shows Reconnect and nothing uses the saved sign-in until
the person connects again.

A GitLab sign-in is used in the person's private chats and in runs of their own
automations. The built-in agent gets GitLab's own hosted tools with it (GitLab's
MCP server at `/api/v4/mcp`): a change needs the person's approval, and there is
no tool to merge, approve a review or delete a pipeline. That server needs GitLab
18.6 or later and must be allowed for the group on gitlab.com or for the instance
on a self-managed GitLab. In Claude Code, Codex and OpenCode chats `git` acts as
that person (see [Coding CLIs](coding-clis.md)), with no limit added by Moyai
beyond the workspace's own switches for GitLab: turned off, or read-only. The
sign-in is not used in Slack, by bots or by Dot. It does not replace the
workspace's GitLab connection, which can be selected beside it; a CLI chat that
has both uses the sign-in for git.

A person's own automations use their GitHub and GitLab sign-ins whether or not
"Use proactively" is on. That switch decides only what Dot may read by itself.
Flipping it changes nothing for the person's chats. Gmail and Calendar are the
exception: there a flip still counts as a change to the account, so a run in
flight stops and the next message starts from the visible conversation.
Where GitHub's or GitLab's hosted tool server is unavailable or does not allow
it for the person, the built-in agent goes on without those tools and says the
connection is unavailable; `git` and `gh` in a CLI chat are not affected.

Setting either GitHub App user field selects that registration, even when a
classic OAuth pair is also configured. Both fields must be present to connect.
Setting either personal pair enables personal GitHub selection for private web
chats and Slack. Neither an absent personal grant,
a disconnect, nor a partially configured pair falls back to the organization's
GitHub bot on those surfaces. Shared web/automation installation workflows
remain independent. When the registration changes, Settings prompts users
to reconnect. The worker rejects grants from the prior registration.
Start a new Slack conversation if an existing computer was created with the
organization GitHub account: its stored account boundary remains enforced
when the deployment switches to personal GitHub.

Validate recovered credentials before enabling them: confirm the app identity,
owner, permissions and callback; complete consent through an isolated real
Moyai deployment; verify a provider read and disconnect. An accepted client
authentication probe alone is not a successful end-to-end consent test. Keep
missing, empty, invalid or unverified pairs unconfigured.

Persist the existing source encryption key and separate native encryption key.
Apply native schema expansion `2026-11-23-personal-oauth-v27` using the normal
release/migration process before starting the changed application.

### Product-dev infrastructure

Product-dev's configuration lives in `BerriAI/litellm-ops` under
`helm/overlays/aws/litellm-dev/us-west-1/litellm-product-dev/moyai/`.
Follow its ConfigMap and ExternalSecret pattern. Shared app secrets belong in
AWS Secrets Manager, not Helm values, source control, or user settings.

For example, after validating and staging a GitHub App pair in
`litellm-product-dev/moyai/runtime`, a JSON6902 patch on the existing
`moyai-runtime` ExternalSecret can add:

```yaml
- op: add
  path: /spec/data/-
  value:
    secretKey: GITHUB_USER_APP_CLIENT_ID
    remoteRef:
      key: litellm-product-dev/moyai/runtime
      property: GITHUB_USER_APP_CLIENT_ID
- op: add
  path: /spec/data/-
  value:
    secretKey: GITHUB_USER_APP_CLIENT_SECRET
    remoteRef:
      key: litellm-product-dev/moyai/runtime
      property: GITHUB_USER_APP_CLIENT_SECRET
```

Use the same mapping for a validated classic OAuth App pair when needed. Stage
the referenced properties before syncing the patch: missing properties can
prevent the ExternalSecret from reconciling. Use the usual reviewed GitOps
rollout for every application role; publishing application code does not
configure provider registrations or deploy these credentials automatically.

## Lifecycle and boundaries

- Ten-minute, single-use state is bound to the individual, login cookie,
  account version, provider, app identity and connection revision. A newer
  attempt or disconnect fences earlier callbacks, including an exchange in flight.
- Personal state has a distinct `personal-app:` prefix at the shared callback.
  Ordinary organization authorization and GitHub installation callbacks retain
  their existing handlers.
- A no-store callback landing page restores first-party browser context before
  authenticated completion. It never redeems a code or reads account data.
- Per-user tokens and pending PKCE material are encrypted in native tables.
  Shared app secrets stay in the existing deployment configuration or encrypted
  GitHub registration. Durable chat grants contain references, not tokens.
- Besides private web chats, personal GitHub works for direct human requests in
  Slack, using the requesting person's individual account, resolved through a current, unambiguous verified work
  email. Stale, conflicting or disabled identity links grant no access.
  Accounting/manual links alone are insufficient. Personal Slack keeps its
  existing service and surface rules.
- Slack admission selects GitHub again for each sender, including replies in
  an existing computer session. Tokens never enter the shared computer.
  Results and files requested in Slack are visible to that conversation.
  The shared computer retains its organization account context; personal
  GitHub does not pin it to the first participant. Tool catalogs, history and
  memory still use the sender's full grant identity. Automated and delegated
  Slack runs cannot acquire this personal access.
- Workers resolve current credentials before tool execution. Expiring tokens
  renew server-side; a database row lock serializes rotating refreshes across
  processes. Credentials without a provider expiry remain usable until revoked;
  a failed renewal asks the person to reconnect.
- Current workspace enabled/read-only policy is checked at dispatch. Personal
  writes require approval, retain prohibited-tool filtering, and are not
  automatically replayed after an uncertain result.
- Disconnect clears saved tokens and pending states and invalidates admitted
  grants. It does not revoke provider-side authorization; the person can also
  revoke Moyai in provider settings.

## Verification

Protocol and browser-fixture tests supplement actual-app/provider proof:

```sh
uv run pytest native/tests/test_personal_oauth.py native/tests/test_product_connections.py native/tests/test_github_publication_setup.py native/tests/test_api_contract.py
MOYAI_TEST_POSTGRES=postgresql://... uv run pytest native/tests/test_native_online_schema.py native/tests/test_native_additive_schema.py native/tests/test_product_schema_versions.py
npm run api:check
npm run typecheck
npm test
npm run build
node --test --test-concurrency=1 tests/browser/native_settings.cjs
```

For local before/after proof, use the supported local
rehearsal with isolated source/native PostgreSQL schemas, source/native keys,
an individual test identity, and `uv run moyai dev`. Run the same Connections
workflow on the baseline and final revisions. Verify real provider consent,
the private account appearing, a read, cancellation and disconnect. Document
substituted identity/bootstrap data and any missing provider prerequisites;
fixture responses do not establish successful provider authorization.

Also test two verified people taking turns in the same Slack thread: each
request must use that sender's GitHub grant, and an unconnected sender must
receive connection guidance without borrowing the previous sender's account
or the organization bot.
