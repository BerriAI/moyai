# Connect GitHub

## Connect your organization

1. In your existing GitHub App's settings, set the callback URL to your Moyai public URL followed by `/api/github/oauth/callback`. Set the post-installation setup URL to the same public URL followed by `/api/github/install/callback`. Leave **Request user authorization (OAuth) during installation** unchecked so GitHub uses the setup URL; Moyai requests authorization after that step.
2. As a Moyai administrator, open **Settings > Organization > GitHub > Configure existing GitHub App**. Enter your app's Client ID, client secret, and private key (the contents of the PEM file), then choose **Save credentials**.
3. If the app is already installed in your GitHub organization, Moyai detects it when you save credentials or refresh GitHub access. Otherwise, choose **Install GitHub App**. On GitHub, select the organization and choose **All repositories** or **Only select repositories**. Authorize the app if prompted so Moyai can verify the installation. If GitHub offers **Request** instead of **Install**, an organization owner must approve it.
4. Moyai returns you to **Settings > GitHub** and shows the connected organization. Choose **Connect another organization** to repeat the installation for another organization. Use **Update credentials** if you rotate the client secret or private key for the same app.

Moyai never creates a GitHub App. It verifies your existing app and saves its credentials encrypted in the existing database. The app needs Metadata read and Contents read, plus Contents write and Pull requests write if harnesses need to push and open pull requests. The flow supports GitHub.com organizations, not personal repository installations or GitHub Enterprise Server.

Use the deployment's existing database, secure browser authentication, and public URL. Credentials are encrypted using the existing deployment session secret (or the existing proxy secret in proxy mode). In development with an in-memory store, connections last only as long as the server process. Use a GitHub organization owner or an account allowed by that organization's GitHub App installation policy.

## Link your GitHub account

In **Settings > GitHub**, click **Link account** and authorize on GitHub to have Moyai push and open pull requests as you. Back in Moyai, confirm your GitHub username and click **View repositories**. The list includes repositories both granted to the Moyai app in a connected organization and accessible to your GitHub user. When the requester has no usable GitHub account link, Moyai acts as the existing GitHub App and can access repositories granted to its active installations.

Describe a repository task in a session; there is no repository picker required to start. A simple checkout and README summary verifies runner network access, Git authentication, and Contents permissions. When the session finishes a turn, its header shows the GitHub checkout, branch, worktree status, last commit, and commits ahead of the locally known upstream or default branch. Click the indicator to refresh it. Paused sessions show Git status again after the workspace resumes.

After committing changes on a task branch, choose **Open PR** and review the proposed title and description. Moyai pushes the selected commit without force-pushing or including uncommitted changes, then opens a pull request ready for review against the repository's default branch as your linked GitHub user. Check **Create as draft** in the dialog to open a draft instead. The GitHub App must be installed on that repository with **Contents: Read and write** and **Pull requests: Read and write**, and your account must have write access. The pull request link appears in the session header.

The server and runner need network access to `api.github.com` and `github.com`. The Moyai image includes Git, Claude Code, and Codex. Opening a pull request from the session does not require the GitHub CLI (`gh`); a custom sandbox image can include it for harnesses that need the CLI.

Select **Disconnect** to remove the GitHub account link from Moyai. To revoke authorization on GitHub as well, use your GitHub account's application settings. To change the organization's repository grant or uninstall the app, use **Manage access** or the organization's **Settings → GitHub Apps**. Removing a grant does not erase source already cloned into a sandbox or retained in a checkpoint.

## Receive GitHub webhooks

To enable GitHub watches and pull request review updates, open **Settings > Organization > GitHub > Set up webhook** as a Moyai administrator. Copy the webhook URL into your GitHub App, enable JSON deliveries, and subscribe to the events listed in Moyai. Choose **Generate secret**, then copy the new secret into your GitHub App before closing the dialog. Moyai encrypts it and won't show it again. If your GitHub App already has a signing secret, choose **Use an existing secret** instead. To rotate or clear it, choose **Manage webhook**. Changes take effect without a restart. If you previously supplied the signing secret through the deployment, save it in Moyai before relying on webhook delivery after upgrading.

## Subscribe to GitHub issues

1. In your GitHub App, grant **Issues** read access, subscribe to the **Issues** event and approve the permission change for each installation. Select the repositories the app may access.
2. As an admin, open **Settings > GitHub** at `/settings/github` and confirm the existing GitHub webhook is configured. If needed, follow the setup steps above.
3. Open **Manage subscriptions** and check the repositories whose issues may trigger bots. Changes save immediately. Uncheck a repository to stop future triggers.

Subscriptions are off by default and tied to the repository and installation IDs. After reinstalling the app, select the repositories again. If the list is empty, check the installation, Issues permission and repository selection. Archived repositories are excluded.

### Run a bot on matching issues

In **Bots**, create a bot from **GitHub Issues**. In your private bot chat, say “Watch newly opened and reopened bugs labeled bug in Example/project. Reproduce them and report the results.” Review the saved instructions in the bot details. You can also edit the instructions directly, putting each rule on its own line.

```text
Watch GitHub issues in Example/project when opened, reopened with label "bug"
Watch GitHub issues in Example/tools when labeled with label "needs triage"
```

Choose any combination of `opened`, `reopened`, `edited`, `labeled`, `unlabeled`, `assigned`, `unassigned` and `closed`. Omit the label clause for all labels. Label changes match the label added or removed. Other events match the labels present on the issue. Additional instructions guide the bot after a session starts.

Each matching bot starts one background task per delivery under its owner's account, subject to repository access and bot concurrency limits. Look in the bot's activity for the session. The template asks the bot to request approval before changes and publication. These instructions guide bot behavior and the usual workspace permissions apply. Disable the bot or remove the watch line to stop future sessions.

## Optional deployment overrides

Leave the Helm `github` values empty to configure your existing app in Settings. Existing deployments can retain these optional overrides:

| Environment variables | Helm values | Behavior |
| --- | --- | --- |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_ORGANIZATION` | `github.appId`, `github.appSlug`, `github.existingSecret`, `github.organization` | Legacy shared organization access. The PEM stays in the referenced Secret under `github.privateKeySecretKey`. |
| `GITHUB_USER_APP_CLIENT_ID`, `GITHUB_USER_APP_CLIENT_SECRET` | `github.userAppExistingSecret` | Use an existing OAuth client for per-user links. Register `/api/github/oauth/callback` at the deployment's public URL with that client. The Secret holds both keys. |

Restrict access to Moyai and grant the app only the repositories and permissions that unlinked sessions should be able to use. Those sessions share the installation's access; they do not inherit the requester's personal GitHub permissions. For legacy shared organization access, use `MOYAI_AUTH_MODE=proxy` and an organization-restricted identity proxy.

## Inbound triggers behind an identity proxy

Event providers do not have a browser identity. Expose only the hook paths you use outside interactive proxy authentication, and leave Moyai's request verification enabled.

- The [Slack workspace bot](../README.md#slack-workspace-bot) uses `/hooks/slack/events` and verifies Slack's signature with the signing secret saved in **Settings → Slack**. The separate `/hooks/slack` automation trigger uses `SLACK_SIGNING_SECRET` if enabled. Both check the original body, request timestamp, and signed URL-verification challenges.
- GitHub App deliveries use `/hooks/github`. Moyai verifies the original body against GitHub's signature using the signing secret saved in **Settings → Organization → GitHub**.
- The generic `/hooks/webhook` automation trigger uses `MOYAI_WEBHOOK_SECRET`. Pass the secret as a bearer credential, not in a URL or browser code.
