# Connect GitHub

## Connect your organization

1. In your existing GitHub App's settings, set the callback URL to your Moyai public URL followed by `/api/github/oauth/callback`. Set the post-installation setup URL to the same public URL followed by `/api/github/install/callback`. Leave **Request user authorization (OAuth) during installation** unchecked so GitHub uses the setup URL; Moyai requests authorization after that step.
2. As a Moyai administrator, open **Settings → Connections → Workspace apps → Git providers → GitHub → Configure existing GitHub App**. Enter your app's Client ID, client secret, and private key (the contents of the PEM file), then choose **Save credentials**.
3. If the app is already installed in your GitHub organization, Moyai detects it when you save credentials or refresh GitHub access. Otherwise, choose **Install GitHub App**. On GitHub, select the organization and choose **All repositories** or **Only select repositories**. Authorize the app if prompted so Moyai can verify the installation. If GitHub offers **Request** instead of **Install**, an organization owner must approve it.
4. Moyai returns you to **Settings → Connections → Workspace apps → Git providers → GitHub** and shows the connected organization. Choose **Connect another organization** to repeat the installation for another organization. Use **Update credentials** if you rotate the client secret or private key for the same app.

Moyai never creates a GitHub App. It verifies your existing app and saves its credentials encrypted in the existing database. The app needs Metadata read and Contents read, plus Contents write and Pull requests write if harnesses need to push and open pull requests. The flow supports GitHub.com organizations, not personal repository installations or GitHub Enterprise Server.

Use the deployment's existing database, secure browser authentication, and public URL. Credentials are encrypted using the existing deployment session secret (or the existing proxy secret in proxy mode). In development with an in-memory store, connections last only as long as the server process. Use a GitHub organization owner or an account allowed by that organization's GitHub App installation policy.

## Link your GitHub account

In **Settings → Connections → Your accounts → Git providers → GitHub**, click **Link account** and authorize on GitHub to have Moyai push and open pull requests as you. Back in Moyai, confirm your GitHub username and click **View repositories**. The list includes repositories both granted to the Moyai app in a connected organization and accessible to your GitHub user. When the requester has no usable GitHub account link, Moyai acts as the existing GitHub App and can access repositories granted to its active installations.

Describe a repository task in a session; there is no repository picker required to start. A simple checkout and README summary verifies runner network access, Git authentication, and Contents permissions. When the session finishes a turn, its header shows the GitHub checkout, branch, worktree status, last commit, and commits ahead of the locally known upstream or default branch. Click the indicator to refresh it. Paused sessions show Git status again after the workspace resumes.

After committing changes on a task branch, choose **Open PR** and review the proposed title and description. Moyai pushes the selected commit without force-pushing or including uncommitted changes, then opens a pull request ready for review against the repository's default branch as your linked GitHub user. Check **Create as draft** in the dialog to open a draft instead. The GitHub App must be installed on that repository with **Contents: Read and write** and **Pull requests: Read and write**, and your account must have write access. The pull request link appears in the session header.

The server and runner need network access to `api.github.com` and `github.com`. The Moyai image includes Git, Claude Code, and Codex. Opening a pull request from the session does not require the GitHub CLI (`gh`); a custom sandbox image can include it for harnesses that need the CLI.

Select **Disconnect** to remove the GitHub account link from Moyai. To revoke authorization on GitHub as well, use your GitHub account's application settings. To change the organization's repository grant or uninstall the app, use **Manage access** or the organization's **Settings → GitHub Apps**. Removing a grant does not erase source already cloned into a sandbox or retained in a checkpoint.

## Receive GitHub webhooks

To enable GitHub watches and pull request review updates, open **Settings → Connections → Workspace apps → Git providers → GitHub → Set up webhook** as a Moyai administrator. Copy the webhook URL into your GitHub App, enable JSON deliveries, and subscribe to the events listed in Moyai. Choose **Generate secret**, then copy the new secret into your GitHub App before closing the dialog. Moyai encrypts it and won't show it again. If your GitHub App already has a signing secret, choose **Use an existing secret** instead. To rotate or clear it, choose **Manage webhook**. Changes take effect without a restart. If you previously supplied the signing secret through the deployment, save it in Moyai before relying on webhook delivery after upgrading.

### Mention Moyai on an issue or pull request

Write `@your-app-name` and what you want in a comment, using the GitHub App's name from its URL. Moyai starts a session, replies on the thread as the app, and links to the session. Mention it again on the same thread to continue.

- Subscribe the app to **Issue comment** events, and give it **Issues: Read and write** and **Pull requests: Read and write** so it can reply.
- Only owners, members and collaborators of the repository can start work. Each person has to link their GitHub account in **Settings > GitHub** first, because Moyai works with the access of whoever wrote the comment.
- Each person gets their own session per thread. On a pull request your session opened, a mention continues that session, but that session keeps its own tool policy: only sessions a mention created run with the commenter's connected tools.
- Moyai only reads new comments on the main conversation. Edited comments, quoted text, code, review comments and comments from bots don't start anything.
- Replies are visible to everyone who can see the repository, and the run itself holds the commenter's connected tools, so it can also act through them. Treat the text of issues and pull requests as untrusted: anyone who can file an issue can try to steer a mentioned run with instructions planted in it. Moyai marks that text as untrusted data in the prompt, but nothing enforces it, so enable mentions only on repositories whose issue authors you trust.

### Watch GitHub issues with a bot

1. In your GitHub App on GitHub, enable **Issues** events and grant the app at least **Issues: Read** on the repositories it should watch. Reuse the webhook URL and signing secret you already configured in Moyai. There is no separate Moyai admin opt-in for each repository.
2. Create a bot from the **GitHub Issues** template and open its private chat. For example, ask: “Watch `my-org/my-repo` for opened or reopened issues labeled `bug`. Summarize each report and flag any missing reproduction steps.” The bot saves a rule like `Watch GitHub issues in my-org/my-repo when opened, reopened with label "bug"` in its standing instructions. Ask it to change or remove a rule from the same chat.
3. Open a matching issue on GitHub. The bot starts a background task with the issue snapshot if its owner has access under the existing GitHub connection. These tasks do not inherit the owner's interactive GitHub credentials; continue in a signed-in turn to inspect the repository or publish changes.

Supported actions are `opened`, `reopened`, `edited`, `labeled`, `unlabeled`, `assigned`, `unassigned`, and `closed`. Omitting the label matches any issue. For `labeled` and `unlabeled`, the filter matches the label that changed.

If a delivery fails because a bot is at its task limit or its owner needs to sign back into Moyai, redeliver it from the GitHub App's delivery history once the bot can start work. GitHub does not automatically retry failed webhook deliveries.

## Optional deployment overrides

Leave the Helm `github` values empty to configure your existing app in Settings. Existing deployments can retain these optional overrides:

| Environment variables | Helm values | Behavior |
| --- | --- | --- |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_ORGANIZATION` | `github.appId`, `github.appSlug`, `github.existingSecret`, `github.organization` | Legacy shared organization access. The PEM stays in the referenced Secret under `github.privateKeySecretKey`. |
| `GITHUB_USER_APP_CLIENT_ID`, `GITHUB_USER_APP_CLIENT_SECRET` | `github.userAppExistingSecret` | Use an existing OAuth client for per-user links. Register `/api/github/oauth/callback` at the deployment's public URL with that client. The Secret holds both keys. |

Restrict access to Moyai and grant the app only the repositories and permissions that unlinked sessions should be able to use. Those sessions share the installation's access; they do not inherit the requester's personal GitHub permissions. For legacy shared organization access, use `MOYAI_AUTH_MODE=proxy` and an organization-restricted identity proxy.

## Inbound triggers behind an identity proxy

Event providers do not have a browser identity. Expose only the hook paths you use outside interactive proxy authentication, and leave Moyai's request verification enabled.

- The [Slack workspace bot](slack-and-teams.md#slack-workspace-bot) uses `/hooks/slack/events` and verifies Slack's signature with the signing secret saved in **Settings → Connections → Workspace apps → Communication → Slack**. The separate `/hooks/slack` automation trigger uses `SLACK_SIGNING_SECRET` if enabled. Both check the original body, request timestamp, and signed URL-verification challenges.
- GitHub App deliveries use `/hooks/github`. Moyai verifies the original body against GitHub's signature using the signing secret saved in **Settings → Connections → Workspace apps → Git providers → GitHub**.
- The generic `/hooks/webhook` automation trigger uses `MOYAI_WEBHOOK_SECRET`. Pass the secret as a bearer credential, not in a URL or browser code.
