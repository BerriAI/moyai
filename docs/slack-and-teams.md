# Slack and Microsoft Teams

How Moyai works as a workspace bot once connected. To install the Slack app, follow [Connect Slack](connect-slack.md).

## Slack workspace bot

Open **Settings → Connections → Workspace apps → Slack → Connect Slack** and follow [Connect Slack](connect-slack.md) to install and test the workspace bot.

Moyai verifies incoming Slack events and stores the app credentials and OAuth tokens encrypted in PostgreSQL. **Disconnect** removes the stored installation and stops delivery.

Mention Moyai or send a DM. For longer tasks, Moyai acknowledges the request and replies when it needs your input or has a result. Click `[↗︎]` on a reply to follow the work in Moyai. You can ask follow-ups without another mention.

To share files, attach a screenshot and ask Moyai to review it or ask for a demo recording in the thread. For an existing Slack app, an admin can add the `files:read` and `files:write` bot scopes under **OAuth & Permissions** and reinstall the app. Text still works without these scopes.

Invite Moyai to a channel and @mention it with a task. Choose **Link Slack profile** in the private prompt, sign in if asked, and confirm your profile. Moyai updates that prompt with the confirmation. It picks up your latest mention if it’s a task you haven’t edited or deleted, and reads what was added under it in the thread. Prompts like `/review` resume automatically. Send Slack controls like `!model` again after linking.

You can also send `link` in a DM and paste the five-minute code into **Settings → Connections → Your accounts → Slack**. Moyai confirms code links and plain links from separately installed bots in a DM. Send `unlink` in a DM to disconnect.

If your profile is already linked and Moyai asks you to sign in again, choose **Sign in to Moyai** within five minutes. Sign in with the same Moyai account. The confirmation tells you whether Moyai picked up your message or you need to resend it.

Linked teammates in the channel can direct your session by default. To keep a session to yourself, choose **Only me** under **Who can steer my Slack threads**; then reply `@Moyai allow @teammate` or `@Moyai revoke @teammate` to change access in one thread. Teammates work in your session with your enabled tools. You keep control of approvals.

In a Slack thread, send `!model` or `@Moyai !model` to see the current harness and model. Use `!model <model-id>` to change the model for the next turn and for new web and Slack sessions. Use `!harness <harness> [model-id]` to switch harnesses in the same session and sandbox. If the runtime is incompatible, the thread follows a linked session instead. Only the session owner can change the harness or model. Send `!help` for the full list. Every command also takes `/` when you tag Moyai, for example `@Moyai /model`. Slack intercepts a bare `/model`, so use `!model` there. Other slash text, such as `@Moyai /review`, goes to the harness as a prompt.

To stop a running task, send `!stop` in its thread, or `@Moyai /stop`. It does the same as **Stop task** in Moyai. Anyone who can steer the session can use it. In a DM, reply in the task's thread. Messages already queued behind the task still run.

Slack's own stop button does the same once the app subscribes to [`agent_session_stopped`](https://docs.slack.dev/reference/events/agent_session_stopped/). New apps created through Moyai include it. For an existing app, a Slack app admin opens **Event Subscriptions → Subscribe to bot events** at api.slack.com/apps, adds `agent_session_stopped`, and saves. It needs no new scope. Reinstall the app if Slack asks. Individual bots support `!stop`, but not the button.

In the web composer, type `!help` or `/help` to see the available commands. Both prefixes work for `!model`, `!harness` and `!flag <what you expected>`. Use `!profile`, `!allow` and `!revoke` in Slack.

Moyai replies in the same thread or DM. To start a separate thread, tag a channel you and Moyai both belong to, for example `@Moyai post the summary in #releases`. Only the session owner can do this, and only in a workspace channel. If a teammate has steered the current turn, wait for it to finish first.

To continue a web chat in Slack, open the session’s **… → Sync with Slack** menu. Choose **Direct message (you)** or a workspace channel you and Moyai both belong to. Moyai posts the session title and link. Reply in that thread to continue with the same context. Use **View Slack conversation** to return to the thread.

After you sync, Moyai also posts each new message you send on the web in that thread, with its attachments, including follow-ups while the harness works on a web message. Everyone in a synced channel can see them. Earlier messages and the harness’s answers to web messages stay in Moyai. If a message cannot be shared, for example because you left the channel or replies are paused with `@Moyai sleep`, it stays in Moyai and the web chat says so.

In a session you started in Slack, new web messages, their attachments and the harness’s answers are posted in the thread or DM where it started. To share something elsewhere, ask Moyai to post in a channel you and the bot both belong to. With LiteLLM sign-in, you can enable personal Gateway tools when you link Slack.

Ask Moyai to find a phrase or filename in a channel or thread. From a workspace channel, it can also search public channels in that workspace that you and the bot both belong to. From a DM or web chat, you can also search private channels you share with the bot. Slack Connect requests stay in the original channel. Moyai does not index your workspace or search DMs.

For an existing app, open **Settings → Connections → Workspace apps → Slack → Manage**. Add the `message.channels` and `message.groups` events and the `channels:history`, `groups:history`, `channels:read` and `groups:read` bot scopes, then reinstall the app.

If a mention starts a session in an existing thread, Moyai includes a bounded excerpt of earlier thread messages in the first prompt. If Slack does not let the bot read the thread, Moyai starts with the mention alone.

For deployment operators: the Slack callback needs Moyai's public HTTPS URL, and Slack must be able to POST to `/hooks/slack/events` without interactive proxy authentication. PostgreSQL and a persistent `MOYAI_SESSION_SECRET` are required for encrypted storage. To supply an app ahead of time, optionally set `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, and `SLACK_SIGNING_SECRET` on the server. No Slack environment variables are needed when setting up an app in Moyai.

## Microsoft Teams (preview)

Moyai can also run as a Microsoft Teams bot. Teams needs PostgreSQL, `MOYAI_SESSION_SECRET`, and Moyai on a public HTTPS URL.

**Add to Microsoft Teams.** An admin opens **Settings → Connections → Workspace apps → Microsoft Teams** and chooses **Add to Microsoft Teams**. Moyai shows a code; the admin copies it, signs in at microsoft.com/devicelogin, and approves Moyai for the organization. Moyai then, with that sign-in:

1. creates a single-tenant Entra app for the bot, a client secret and its service principal (Microsoft Graph);
2. registers a free (F0) Azure Bot in a `moyai` resource group, with the messaging endpoint `https://<moyai>/hooks/teams/messages`, and turns on its Microsoft Teams channel (Azure Resource Manager). If the admin has more than one Azure subscription, Moyai asks which to use;
3. adds the Moyai app to the organization's Teams app catalog;
4. checks the bot with Microsoft, stores its credentials encrypted, and starts answering without a restart.

It ends with **Open in Teams**. The admin needs to be able to consent for the organization and create app registrations (Global Administrator, or Cloud Application Administrator with Teams Administrator), and Contributor on an Azure subscription. Without Teams admin rights, the bot is still connected and Moyai offers the app package to upload instead. If a step fails, Moyai removes what it created and saves nothing. Tenants whose Conditional Access blocks the device code flow need the manual setup below.

Sign-in uses BerriAI's multi-tenant public client app, because each self-hosted Moyai has its own URL and can't have a redirect URI registered for it. A deployment can use its own app instead with `MOYAI_TEAMS_SETUP_CLIENT_ID`. That app needs:

- Supported account types: **Accounts in any organizational directory (multitenant)**.
- Authentication → **Allow public client flows: Yes** (device code flow). No redirect URI or client secret.
- API permissions, all **delegated**: Microsoft Graph `Application.ReadWrite.All`, `AppCatalog.ReadWrite.All`, `offline_access`; Azure Service Management `user_impersonation`. Each customer's admin consents to them during sign-in.

**Use an existing Azure Bot.** Under **Advanced**, an admin can instead create a single-tenant Azure Bot with the Microsoft Teams channel, copy the messaging endpoint into it, and enter the Microsoft app ID, tenant ID and client secret value. Choose **App package** to download the Teams app and upload it as a custom app. To update it later, download the package again and upload it over the existing app. The package version is the UTC time of the download, to the second, so a later download has a higher version.

Enter a new secret for the same app and tenant to rotate it. Changing the app or tenant ID means everyone links again. Instead of the in-app setup, a deployment can set `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD`, and optionally `TEAMS_TENANT_ID` and `TEAMS_ALLOWED_TENANTS` on the server; settings saved in Moyai take precedence.

In Teams, mention Moyai in a channel or chat, or DM it. Moyai replies in the same chat or reply chain. To link your account, open **Settings → Connections → Your accounts → Microsoft Teams** in Moyai and choose **Open in Microsoft Teams**. Add Moyai if Teams asks, send `link` in that chat to get a private code, then paste it in Moyai. The app must already be in your organization’s Teams app catalog, or uploaded for you. Send `unlink` to remove it. If your Moyai sign-in lapses, the bot sends a button that signs you back in. Approval requests link back to Moyai.
