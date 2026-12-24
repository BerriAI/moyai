# Authentication and access

How people sign in to Moyai and how sessions reach external systems: LiteLLM gateway sign-in, Moyai accounts with single sign-on, GitHub organization access, and workload identity.

## Sign in with LiteLLM Gateway

To let users sign in through LiteLLM instead of using Moyai accounts and Okta, set `auth.mode=litellm` and point `gateway.apiBase` at a gateway that supports hosted sign-in and publishes `/.well-known/litellm-cli-auth`. Connect Moyai's public HTTPS URL in the LiteLLM dashboard (`moyai_url`). The callback is `/auth/litellm/callback`. Users choose a team during sign-in and use its models and MCP tools without a virtual key.

Outside Helm, set `MOYAI_AUTH_MODE=litellm`, `LITELLM_API_URL`, `MOYAI_PUBLIC_URL`, `MOYAI_SESSION_SECRET`, and `DATABASE_URL`. Moyai accepts the gateway URL with or without `/v1`. It registers automatically or accepts an existing `MOYAI_GATEWAY_LOGIN_REGISTRATION` for the same gateway and callback. In-memory mode keeps sign-ins for the lifetime of one process.

Moyai uses authorization code with S256 PKCE and signs hosted requests with a per-login DPoP key. Runners receive a credential for the active run and selected model, valid for up to one hour. Each team has separate Moyai sessions and automations. Signing out ends the grant immediately in Moyai and requests revocation in LiteLLM. Sign in again after seven days or when LiteLLM rejects renewal. HTTP loopback callbacks are for local development and can receive LiteLLM's CLI bearer grant.

## Accounts, roles, and single sign-on

See [Connect Okta](connect-okta.md) for single sign-on and [Add users and teams](users-and-teams.md).

This is the default sign-in mode. Set `MOYAI_PUBLIC_URL`, a random `MOYAI_SESSION_SECRET` of at least 32 characters, and `DATABASE_URL`. Everything else is configured in the app.

`MOYAI_AUTH_MODE=dev` (Helm: `auth.mode=dev`) turns sign-in off and treats every request as an admin. Use it only for local development.

On a new install, the first visitor sees **Set up Moyai** and creates the platform admin with an email and password. The setup screen closes once an admin exists. The admin then opens **Settings**.

**Settings → Security & privacy** lets admins turn on PostHog feedback and set the project's HTTPS ingestion host and API key. The key is write-only. When enabled, `!flag <what you expected>` in a web session or Slack thread sends the comment and related identifiers to your PostHog project without sending the transcript or retaining a feedback report in Moyai.

**Settings → AI Gateway** connects LiteLLM. With **Service account token**, everyone uses the gateway permissions of the token, which Moyai stores encrypted in PostgreSQL. With **Token exchange**, Moyai forwards each SSO user's IdP-issued JWT directly to LiteLLM and renews it with the IdP's refresh token. Configure single sign-on before using this method. **Test connection** lists models with the selected credential; for token exchange, save the settings and sign in with SSO before testing. Changing the gateway URL or authentication method requires SSO users to sign in again. Existing `LITELLM_API_URL` and `LITELLM_API_KEY` values seed legacy connections; they do not override settings saved in the UI.

**Settings → People & access → Single sign-on** connects an OIDC identity provider such as Okta. Create an OIDC app with the redirect URI shown on the page (`/auth/oidc/callback`), then enter the issuer URL, client ID, and client secret. Moyai checks the issuer's discovery document before saving and stores the client secret encrypted in PostgreSQL. From then on, anyone who opens Moyai goes straight to the identity provider. The password form stays at `/?local` for admins. Moyai uses Authorization Code with S256 PKCE and `nonce`, and verifies ID tokens against `jwks_uri`. Configure your identity provider to include the team claim (default `groups`) in the ID token with the LiteLLM team ID. If discovery advertises a scope with the same name as the claim, Moyai requests it automatically.

**Settings → People & access → Users** lists everyone who can sign in. People who sign in with SSO for the first time join as members of the team in their claim. Admins can add password accounts, change roles, reset passwords, and disable or remove people. Moyai always keeps at least one active admin. Every user can see their team and its members in the **Team members** tab, and **Roles & permissions** lists what admins and members can do.

**Settings → Security & privacy → Telemetry** controls anonymous usage telemetry, which is on by default. Once a day, starting 24 hours after install, Moyai sends one event with counts of AI gateway, MCP gateway and skills usage, and of how often each page was opened. It never says who opened a page. It sends no personal data and no prompts. See [packages/server/src/telemetry/README.md](../packages/server/src/telemetry/README.md) for the exact payload.

Roles come only from Moyai's user directory, in every sign-in mode. In `litellm` and `proxy` modes, new people also join as members, and the first person to complete setup becomes the admin.

In Helm, set `auth.sessionSecretExistingSecret`, `database.existingSecret`, and optionally `gateway.apiBase`.

To start with single sign-on already connected, also set `auth.sso.issuer`, `auth.sso.clientId`, and `auth.sso.clientSecretExistingSecret` (key `auth.sso.clientSecretKey`, default `MOYAI_SSO_CLIENT_SECRET`), plus `auth.sso.scopes`, `auth.sso.teamClaim`, or `auth.sso.audience` when they differ from the defaults. Moyai applies these values on startup whenever they change, so edits made in Settings, including turning single sign-on off, stand until the Helm values change. If the issuer's discovery document can't be read, or the values switch to another issuer while no admin signs in with a password, Moyai logs a warning and doesn't save them. There is no setup screen. When no admin exists, the first person to sign in becomes the admin. Someone signing in for the first time with a verified email (`email_verified`) that belongs to an admin's password account also joins as an admin, and everyone who already has an account keeps their role.

## GitHub organization access

A Moyai administrator can connect an existing GitHub App from **Settings → Connections → Workspace apps → Git providers → GitHub** and approve repositories in GitHub. Users then link their GitHub accounts so their harnesses can discover the repositories they can access. See [Connect GitHub](connect-github.md).

## Workload identity (OIDC)

Enabled under **Cloud access** in **Settings → Security & privacy** (or with `MOYAI_WORKLOAD_IDENTITY=true`), the Moyai server becomes an OIDC issuer and every active turn can mint short-lived identity tokens with the `moyai-oidc` CLI on the sandbox PATH. Admins add cloud targets — AWS IAM roles, GCP service accounts, Vault roles — in the same Settings page, and sessions are told about them automatically each turn: no static cloud credentials in sandboxes, no hand-written access prompts, and audit logs that name the session and its owner. See [Workload identity](workload-identity.md).
