# Connect GitHub

## Connect your organization

1. In your existing GitHub App's settings, set the callback URL to your Moyai public URL followed by `/api/github/oauth/callback`. Set the post-installation setup URL to the same public URL followed by `/api/github/install/callback`. Leave **Request user authorization (OAuth) during installation** unchecked so GitHub uses the setup URL; Moyai requests authorization after that step.
2. As a Moyai administrator, open **Settings > Organization > GitHub > Configure existing GitHub App**. Enter your app's Client ID, client secret, and private key (the contents of the PEM file), then choose **Save credentials**.
3. If the app is already installed in your GitHub organization, Moyai detects it when you save credentials or refresh GitHub access. Otherwise, choose **Install GitHub App**. On GitHub, select the organization and choose **All repositories** or **Only select repositories**. Authorize the app if prompted so Moyai can verify the installation. If GitHub offers **Request** instead of **Install**, an organization owner must approve it.
4. Moyai returns you to **Settings > GitHub** and shows the connected organization. Choose **Connect another organization** to repeat the installation for another organization. Use **Update credentials** if you rotate the client secret or private key for the same app.

Moyai never creates a GitHub App. It verifies your existing app and saves its credentials encrypted in the existing database. The app needs Metadata read and Contents read, plus Contents write and Pull requests write if agents need to push and open pull requests. Moyai does not use the app's webhooks. The flow supports GitHub.com organizations, not personal repository installations or GitHub Enterprise Server.

Use the deployment's existing database, secure browser authentication, and public URL. Credentials are encrypted using the existing deployment session secret (or the existing proxy secret in proxy mode). In development with an in-memory store, connections last only as long as the server process. Use a GitHub organization owner or an account allowed by that organization's GitHub App installation policy.

## Link your GitHub account

In **Settings > GitHub**, click **Connect your GitHub account** and authorize on GitHub. Back in Moyai, confirm your GitHub username and click **View repositories**. The list includes repositories both granted to the Moyai app in a connected organization and accessible to your GitHub user.

Describe a repository task in a session; there is no repository picker required to start. A simple checkout and README summary verifies runner network access, Git authentication, and Contents permissions. A draft pull request from a test branch also verifies write permissions. The server and runner need network access to `api.github.com` and `github.com`. The Moyai image includes Git and the Claude Code and Codex harnesses. Install the GitHub CLI (`gh`) in a custom sandbox image if agents will use it to inspect or open pull requests.

Select **Disconnect** to remove the GitHub account link from Moyai. To revoke authorization on GitHub as well, use your GitHub account's application settings. To change the organization's repository grant or uninstall the app, use **Manage access** or the organization's **Settings → GitHub Apps**. Removing a grant does not erase source already cloned into a sandbox or retained in a checkpoint.

## Optional deployment overrides

Leave the Helm `github` values empty to configure your existing app in Settings. Existing deployments can retain these optional overrides:

| Environment variables | Helm values | Behavior |
| --- | --- | --- |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_ORGANIZATION` | `github.appId`, `github.appSlug`, `github.existingSecret`, `github.organization` | Legacy shared organization access. The PEM stays in the referenced Secret under `github.privateKeySecretKey`. |
| `GITHUB_USER_APP_CLIENT_ID`, `GITHUB_USER_APP_CLIENT_SECRET` | `github.userAppExistingSecret` | Use an existing OAuth client for per-user links. Register `/api/github/oauth/callback` at the deployment's public URL with that client. The Secret holds both keys. |

Legacy shared organization access still requires `MOYAI_AUTH_MODE=proxy` and an organization-restricted identity proxy because every admitted session can use the installation's permissions, regardless of the user's personal GitHub access. Configuring an app in Settings uses per-user repository permissions and does not require proxy mode.

## Inbound triggers behind an identity proxy

Event providers do not have a browser identity. Expose only the hook paths you use outside interactive proxy authentication, and leave Moyai's request verification enabled.

- The [Slack workspace bot](../README.md#slack-workspace-bot) uses `/hooks/slack/events` and verifies Slack's signature with the signing secret saved in **Admin → Workspace Integrations**. The separate `/hooks/slack` automation trigger uses `SLACK_SIGNING_SECRET` if enabled. Both check the original body, request timestamp, and signed URL-verification challenges.
- The generic `/hooks/webhook` automation trigger uses `MOYAI_WEBHOOK_SECRET`. Pass the secret as a bearer credential, not in a URL or browser code.
