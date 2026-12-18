# Connect Slack

Install the Moyai bot in your Slack workspace. You need a Moyai admin who can install Slack apps, and Moyai must be reachable on a public HTTPS hostname.

1. As a Moyai admin, open **Settings → Slack → Connect Slack**. Click **Create a preconfigured Slack app**, copy the **Client ID**, **Client Secret**, and **Signing Secret** from Slack's **Basic Information** page into Moyai, then choose **Save and connect** and approve the install. If the app is already configured, just approve the install in Slack.
2. Slack uses OAuth v2 and the HTTP Events API. The app's OAuth redirect ends in `/api/admin/integrations/slack/oauth/callback`; bot installs from chat use a second redirect ending in `/api/integrations/slack/bots/callback` — both must be listed under the app's **Redirect URLs**, or Slack shows "redirect_uri did not match any configured URIs" when a bot owner clicks **Add to Slack**. The Events API request URL ends in `/hooks/slack/events`; the Interactivity request URL ends in `/hooks/slack/interactive`. All use Moyai's public HTTPS hostname. Slack must be able to POST to the hook URLs without interactive sign-in. If Slack cannot verify the URL during setup, retry verification in **Event Subscriptions** after saving the app credentials in Moyai.
3. For an existing Slack app, open **Interactivity & Shortcuts** and enable **Interactivity**. Set both **Request URL** and **Options Load URL** to Moyai’s public HTTPS address followed by `/hooks/slack/interactive`. Save your changes. New apps created through Moyai already have both URLs.
4. Invite the bot to a channel and @mention it with a task. Follow the account-link prompt if needed, then check the thread for a reply. Agent prompts like `/review` resume automatically. Send Slack controls like `!model` again after linking.
5. In that thread, send `@Moyai !model` and type a provider or model name in the menu. Choose a result and tap **Save** to use it on the next turn. Use `@Moyai !agent` to search agents. To try profile search, save your current settings with `@Moyai !profile save fast`, then send `@Moyai !profile` and search for `fast`. If menus stay empty, check **Options Load URL**. If **Save** fails, check **Request URL**.

## Managed bots

Moyai sets managed apps' Events API URL to `https://<moyai-host>/hooks/slack/events?bot=<botId>`. The managed app uses its own signing secret. Keep this endpoint and the signed PNG route under `/hooks/slack/events/avatar/` reachable without interactive sign-in.

For an existing workspace app, update its manifest with the permissions below before reauthorizing. Moyai checks existing managed apps when their owner opens the bot's Slack settings and migrates them using the owner's manager grant. If Moyai shows **Reauthorize in Slack**, follow the prompt using the linked Slack account. A workspace admin may need to approve the permissions; after approval, return to Moyai and retry if needed. Slack message avatars use the Moyai avatar, but the app's profile icon still requires uploading the PNG from **Download avatar**.

## Permissions and events

### Workspace bot scopes

- `app_mentions:read` — Receive mentions of the workspace bot.
- `chat:write` — Post replies, notices, and interactive controls.
- `im:history` — Receive and read direct messages.
- `channels:history` — Receive and read messages in public channels the bot has joined.
- `groups:history` — Receive and read messages in private channels the bot has joined.
- `users:read` — Look up Slack users for profiles and account linking.
- `channels:read` — Verify public channel membership and resolve channels.
- `groups:read` — Verify private channel membership and resolve channels.
- `files:read` — Read Slack file attachments.
- `files:write` — Upload files to Slack.
- `reactions:write` — Acknowledge thread controls with emoji reactions.

### Workspace manager user scopes

- `app_configurations:write` — Create or update managed bot app manifests.
- `managed_apps:install` — Install or reinstall managed bot apps in the workspace.
- `app_configurations:read` — Read a managed bot's existing manifest before changing it.

Moyai uses the workspace app's user OAuth grant for these app configuration operations. It does not request a separate Slack configuration token.

### Managed bot scopes

- `app_mentions:read` — Receive mentions directed to this managed bot.
- `chat:write` — Post replies and notices as this bot.
- `channels:read` — Verify public channel membership.
- `groups:read` — Verify private channel membership.
- `chat:write.customize` — Use the Moyai bot's name and avatar on its Slack replies.

### Workspace bot events

- `app_mention` — Receive mentions in channels.
- `message.im` — Receive direct-message prompts and controls.
- `message.channels` — Receive public-channel thread activity.
- `message.groups` — Receive private-channel thread activity.

### Managed bot events

- `app_mention` — Route a mention to the corresponding Moyai bot.
