# GitHub access

After deployment, open **Admin → Integrations → GitHub** at `/admin/integrations`. GitHub credentials are optional at deployment time. The saved settings apply to all teams on this Moyai server.

## Administrator access and storage

- With `MOYAI_AUTH_MODE=litellm`, LiteLLM proxy admins can configure GitHub.
- With `MOYAI_AUTH_MODE=proxy`, list the verified admin email addresses in `MOYAI_GITHUB_ADMIN_EMAILS`, separated by commas. Helm uses `github.adminEmails`. The proxy must verify the email header as described below.
- Set `MOYAI_PUBLIC_URL` to the browser origin and `MOYAI_SESSION_SECRET` to the same random secret of at least 32 characters on every replica. Set `DATABASE_URL` to shared PostgreSQL to persist encrypted settings and user tokens. In-memory storage lasts for one server process.

Changes apply on the next agent turn. Saving a replacement configuration invalidates previous personal connections. **Disable** turns off GitHub for all users. Previously cloned files may still exist in retained workspaces and checkpoints.

## Create a GitHub App

1. Choose **Per-user OAuth → Create a new GitHub App**. Enter your GitHub organization or leave the field blank for a personal installation.
2. Choose **Create GitHub App**. Sign in to GitHub, name the private app and review the requested read and write permissions for Contents and Pull requests.
3. Complete registration in the same browser within one hour. GitHub redirects to `/api/github/settings/manifest/callback`. Moyai exchanges the single-use code and encrypts the OAuth client credentials. It discards the installation key and webhook secret.
4. In **Admin → Integrations**, choose **Install GitHub App** and select repositories in GitHub. Each person can access the repositories and actions allowed by both their GitHub account and the installation.

If GitHub created the app but the browser lost the registration session, generate a client secret in the app's GitHub settings and use the existing app flow below. [GitHub App manifest registration](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)

## Use an existing registration

1. Choose **Per-user OAuth** and select **Use an existing GitHub App** or **Use an OAuth App**. The classic OAuth App requests `repo` and `read:org` for access across personal and organization repositories, subject to the user's permissions and organization policies.
2. Copy the displayed authorization callback URL into the registration on GitHub. It ends in `/api/github/oauth/callback`. For a GitHub App, install it on the accounts and repositories you want to enable.
3. Enter the client ID and client secret. **Test connection** opens GitHub in a new tab. After GitHub verifies the account, return to the settings tab and choose **Save**. When editing the same registration, leave the secret blank to reuse it.

## Connect a personal account

Each person opens **Integrations → Connect GitHub** and authorizes their account. **View repositories** shows the account's catalog. **Disconnect** removes the local grant. Users can also revoke access in GitHub.

Git, `gh`, and repository discovery use the session owner's token. The optional hosted MCP setting also passes that token directly to GitHub's hosted MCP endpoint on `api.githubcopilot.com` in interactive chats with HTTP MCP support. LiteLLM manages its own MCP servers independently. A disconnected user receives an empty repository catalog and empty GitHub credentials. Bots run with the caller's access and automations use their owner's access.

## Deployment overrides

With `MOYAI_GITHUB_AUTH_MODE` unset, saved settings take precedence over environment defaults. If both credential sets exist at startup, personal OAuth takes precedence. Pin `MOYAI_GITHUB_AUTH_MODE` (Helm `github.authMode`) to `oauth`, `app` or `disabled` for read-only configuration from the environment. Configure one registration for `oauth`.

- Classic OAuth App uses `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET` (Helm `github.oauthExistingSecret`).
- GitHub App user authorization uses `GITHUB_USER_APP_CLIENT_ID` and `GITHUB_USER_APP_CLIENT_SECRET`.
- Shared installation access uses the four app settings below.

## Shared GitHub App

Choose **Shared GitHub App** to use one organization's installation. Everyone admitted to this deployment gets the installation's permissions on its approved repositories. Use a workspace restricted to people authorized for all of that code.

## Before connecting

You need:

- LiteLLM sign-in or an identity-aware proxy that admits only approved users.
- A GitHub organization owner who can install and manage the app. GitHub also allows some repository administrators to install apps when organization policy and the requested permissions permit it; an organization owner is the simplest path for an organization-wide grant. See [GitHub's installation requirements](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party#requirements-to-install-a-github-app).
- A deployment administrator who can configure the Moyai server and store the app's private key as a secret.
- A runner image with Git and the coding harness you use. Install the GitHub CLI (`gh`) in that image if agents will use CLI commands to inspect or open pull requests.
- Network access from the server and runner to `api.github.com` and `github.com`.

Shared installation access supports one GitHub.com organization per Moyai deployment.

## Register the app

Create a GitHub App owned by your organization from its **Settings → Developer settings → GitHub Apps**. Set the homepage to your Moyai deployment. For an app used only by its owning organization, choose the installation visibility appropriate for that organization.

For coding work that creates branches and pull requests, use these repository permissions:

| Permission | Access | Purpose |
| --- | --- | --- |
| Metadata | Read | Discover the repositories approved for the installation. |
| Contents | Read and write | Clone repositories, read source, and push branches. Read-only is sufficient if you only want analysis. |
| Pull requests | Read and write | Read and create pull requests, and participate in reviews. |
| Issues | Optional, read or read and write | Read or manage issues when those tasks are part of your workflow. |
| Checks and Actions | Optional, read | Inspect checks, workflow runs, and logs during CI investigations. |
| Workflows | Optional, write | Change files under `.github/workflows`. |

Repository administration and organization membership permissions are not required by Moyai's repository discovery flow. GitHub's [permission guide](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app#choosing-permissions-for-git-access) explains Git access, and the [pull requests API reference](https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request) identifies the permission needed to open pull requests. Add permissions only for tasks you intend to enable; GitHub asks installation owners to approve later permission increases.

Moyai discovers installations through GitHub's API. This flow does not use an OAuth callback or a GitHub webhook receiver. Leave the app's webhook **Active** option off unless you have separately implemented and verified a receiver. The generic `/hooks/webhook` automation endpoint is not a GitHub App installation callback.

After creating the app, record its **App ID** and slug, then generate a private key. The slug is the name in `https://github.com/apps/YOUR-APP-SLUG`; it is not the App ID or OAuth Client ID.

## Connect the shared installation

Enter the organization, App ID, slug and PEM private key in **Configure GitHub**. Test the connection and save. If the app needs installation, choose **Install GitHub App** and select repositories in GitHub.

For environment-managed access, set the following on the Moyai **server**.

| Variable | Value |
| --- | --- |
| `GITHUB_ORGANIZATION` | Exact GitHub organization login, such as `example-org`. |
| `GITHUB_APP_ID` | Numeric App ID from the app settings. |
| `GITHUB_APP_SLUG` | App slug used in its GitHub URL. |
| `GITHUB_APP_PRIVATE_KEY` | Complete RSA private key in PEM format. Multiline PEM and literal `\n` escapes are supported. |
| `MOYAI_PUBLIC_URL` | External browser URL, such as `https://moyai.example.com`. Used for the allowed browser origin. |
| `MOYAI_AUTH_MODE` | `proxy` or `litellm`. |
| `MOYAI_AUTH_PROXY_SECRET` | In proxy mode, a random secret of at least 32 characters shared by the server and trusted proxy. |

For environment-managed installations, supply all four GitHub values. Store the private key in your deployment's secret manager. For Kubernetes, load the PEM from a Secret with `valueFrom.secretKeyRef`. Moyai verifies the installation against the configured app and organization.

For the Helm chart, reference existing Kubernetes Secrets in your deployment values:

```yaml
publicUrl: https://moyai.example.com

auth:
  mode: proxy
  proxy:
    existingSecret: moyai-proxy-auth # key: MOYAI_AUTH_PROXY_SECRET

github:
  organization: example-org
  appId: "123456"                  # replace with your App ID
  appSlug: your-moyai-app
  existingSecret: moyai-github     # key: GITHUB_APP_PRIVATE_KEY
```

The Secrets must exist in the release namespace. You can override their key names with `auth.proxy.secretKey` and `github.privateKeySecretKey`. The chart reads both secrets through `secretKeyRef`; no private key or shared secret belongs in this values file. The default chart continues to use development authentication and the internal service URL when these options are omitted.

The app's private key stays on the server. Before each agent turn, Moyai requests a short-lived installation token and refreshes the complete approved repository inventory, including paginated results. The runner receives credentials in its process environment and an in-memory Git credential helper. Repository remotes use ordinary HTTPS URLs without credentials. The workspace catalog at `.moyai/repositories.json` contains repository metadata and clone URLs, not tokens.

GitHub installation tokens [expire after one hour](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation). Moyai refreshes them on subsequent turns, including warm resumes. An individual turn that runs beyond the token's lifetime may need a new turn before further authenticated Git operations succeed.

## Authorize repositories

1. Open **Integrations → GitHub** in Moyai and choose the GitHub installation action.
2. Sign in to GitHub as the organization owner and select the configured organization.
3. Choose **All repositories** or **Only select repositories**, then review the app's requested permissions and install it. If GitHub shows **Request**, an organization owner still needs to approve access.
4. Return to Moyai and refresh GitHub access. The approved repositories should appear in the list.

Installation is enforced by GitHub. Installing the app on a personal account or a different organization does not connect that account to this deployment. This follows the organization-and-repository selection pattern described in [Devin's GitHub setup](https://docs.devin.ai/integrations/gh#setting-up-the-integration).

## Verify a real repository task

An installed app and a visible repository list confirm installation discovery and metadata access. They do **not** prove that a runner can clone, push, or create pull requests.

Use a small repository approved for testing:

1. Ask Moyai to find the repository in its catalog, clone it, and summarize its README. This checks the server-to-runner handoff, network access, Git helper, and Contents permission.
2. If write access is intended, explicitly ask for a small change on a new branch and a pull request. Inspect the resulting branch and pull request in GitHub. This checks write permissions and the actual harness tooling.
3. Run the same task after a new session or warm resume to check credential refresh.

Do not paste tokens into prompts, commands, Git remote URLs, or repository files. A listing failure, clone failure, and push failure indicate different problems; use the actual failing operation to choose the next check.

## Change or remove access

Use **Manage access on GitHub** from the integration, or open the organization's **Settings → GitHub Apps** and configure the installation. Add or remove selected repositories there. Return to Moyai and refresh the repository list. New turns refresh their catalog and credentials from the installation; no second repository allowlist is stored in Moyai.

To disconnect, suspend or uninstall the app in GitHub. Removing access does not erase source that was already cloned into a sandbox or retained in a checkpoint. Stop affected work and remove retained workspaces/checkpoints separately if that data must be erased.

## Configure verified proxy authentication

GitHub organization selection controls repositories. The access proxy controls who may use this Moyai deployment. The proxy must authenticate users through your identity provider and require membership in the approved organization or access group before forwarding requests.

1. Generate a random shared secret of at least 32 characters and store it in the proxy and Moyai server secret configuration. Set `MOYAI_AUTH_MODE=proxy`, `MOYAI_AUTH_PROXY_SECRET`, and the external `MOYAI_PUBLIC_URL` on the server.
2. Configure the proxy to **remove** any client-supplied `X-Moyai-Auth-Secret` and `X-Moyai-User-Email` headers. After a successful identity and organization check, it must replace them with the shared secret and the verified user's email:

   ```text
   X-Moyai-Auth-Secret: <server-and-proxy shared secret>
   X-Moyai-User-Email: <email from the authenticated identity>
   ```

3. Keep the shared secret out of the browser. Forward it only on the trusted proxy-to-server connection. Restrict direct access to the Moyai server and runner services so requests cannot bypass the proxy. Use TLS where that connection crosses an untrusted network.
4. Set `MOYAI_PUBLIC_URL` to the URL users actually open, not an internal Kubernetes service URL. In proxy mode, Moyai restricts CORS to this origin and rejects cross-origin browser mutations under `/api/`. Retain the access proxy's own origin/CSRF protections too. Server-to-server requests without an `Origin` header remain allowed and still require the authentication appropriate to their route.
5. Verify access with a signed-out browser, an unapproved account, and an approved account. Only the approved account should reach `/api/me`, repository metadata, and session creation. Direct requests without the correct proxy headers must receive `401` on authenticated API routes.

Moyai compares the shared secret in constant time and validates the asserted email. The email maps to a stable member identity. Proxy mode ignores legacy session cookies, bearer session tokens, and client-supplied roles. Its authentication is checked on every request; users do not receive a replacement Moyai login cookie. The proxy remains responsible for identity verification and organization membership. A matching email domain alone is not an organization membership check.

The email-only development login is available only in `MOYAI_AUTH_MODE=dev`. Login requests in `proxy`, `oidc`, or `local` modes are rejected. OIDC issuer/client configuration alone does not implement an OIDC authentication flow; connect that identity provider through your verified access proxy. Development quickstart without GitHub configuration remains available.

Runner endpoints belong on the private service network. Internal checkpoint transfers use URLs signed for a specific key, HTTP method, and expiry in proxy mode. If your runner uses the public relay URL, forward only those checkpoint paths outside interactive login so Moyai can verify their signatures; never bypass the signature checks. Repository access is shared by sessions started through both the web UI and verified automations.

### Authenticate inbound triggers

Event providers do not have a browser identity. Expose only the required `/hooks/*` route outside the identity proxy's interactive login, and let Moyai verify that provider's credentials:

- For Slack, set `SLACK_SIGNING_SECRET` to the Slack app's signing secret. Moyai verifies the signature against the original JSON body and rejects timestamps outside a five-minute window. The URL-verification challenge is also signature-checked.
- For generic webhooks, set `MOYAI_WEBHOOK_SECRET` to a strong random secret, such as 32 random bytes. Send it as `Authorization: Bearer <secret>` with each request. Keep it out of query strings and browser code.

Configured hook secrets are always enforced. When using proxy authentication or any GitHub configuration, a hook with no configured secret is unavailable (`503`); a request with missing or incorrect credentials is rejected (`401`). Unsigned hooks are supported only in development mode with no GitHub configuration. Do not forward proxy identity headers onto these event routes or disable their signature checks to make a provider connect.

For Helm deployments, the optional `hooks.slackSigningSecretExistingSecret` and `hooks.webhookSecretExistingSecret` values refer to Secrets containing `SLACK_SIGNING_SECRET` and `MOYAI_WEBHOOK_SECRET`, respectively. Leave unused providers unconfigured. These secrets are separate from the identity proxy secret and GitHub App private key.
