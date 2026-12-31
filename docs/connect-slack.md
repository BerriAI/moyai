# Connect Slack

Install the Moyai bot in your Slack workspace. You need a Moyai admin who can install Slack apps, and Moyai must be reachable on a public HTTPS hostname.

1. As a Moyai admin, open **Settings → Connections → Workspace apps → Slack → Connect Slack**. Click **Create a preconfigured Slack app**, copy the **Client ID**, **Client Secret**, and **Signing Secret** from Slack's **Basic Information** page into Moyai, then choose **Save and connect** and approve the install. If the app is already configured, just approve the install in Slack.
2. Slack uses OAuth v2 and the HTTP Events API. The app's OAuth redirect ends in `/api/admin/integrations/slack/oauth/callback`; bot installs from chat use a second redirect ending in `/api/integrations/slack/bots/callback` — both must be listed under the app's **Redirect URLs**, or Slack shows "redirect_uri did not match any configured URIs" when a bot owner clicks **Add to Slack**. The Events API request URL ends in `/hooks/slack/events`; the Interactivity request URL ends in `/hooks/slack/interactive`. All use Moyai's public HTTPS hostname. Slack must be able to POST to the hook URLs without interactive sign-in. If Slack cannot verify the URL during setup, retry verification in **Event Subscriptions** after saving the app credentials in Moyai.
3. For an existing Slack app, open **Interactivity & Shortcuts** and enable **Interactivity**. Set both **Request URL** and **Options Load URL** to Moyai’s public HTTPS address followed by `/hooks/slack/interactive`. Save your changes. New apps created through Moyai already have both URLs.
4. Invite the bot to a channel and @mention it with a task. Follow the account-link prompt if needed, then check the thread for a reply. Prompts like `/review` resume automatically. Send Slack controls like `!model` again after linking.
5. In that thread, send `@Moyai !model` and type a provider or model name in the menu. Choose a result and tap **Save** to use it on the next turn. Use `@Moyai !harness` to search harnesses. To try profile search, save your current settings with `@Moyai !profile save fast`, then send `@Moyai !profile` and search for `fast`. If menus stay empty, check **Options Load URL**. If **Save** fails, check **Request URL**. The same commands work in a DM with Moyai, and every command also takes `/` when you tag Moyai, for example `@Moyai /model`. Slack intercepts a bare `/model`, so use `!model` instead. In a chat with an individual bot, the bot’s owner sets the model and harness. If a session’s model isn’t in its owner’s catalog, or its harness is disabled, Moyai says so instead of starting the task.

## Open a teammate's channel session

Anyone who can steer a channel session by replying in its thread can also open its Moyai link: a member of that channel with a linked Slack profile, unless the owner chose **Only me** and has not allowed them. They see the whole session, including tool activity, files, and messages from before it was synced to Slack.

Once they send a message, from Slack or the web, the session appears under **Recent** in their sidebar as **Started by** its owner for as long as they can open it.

Send `!pin` or `!unpin` in the thread or the web chat to pin the session in your own sidebar (`/pin` and `/unpin` also work in the web chat, or in Slack when you tag Moyai). Pinning a teammate's session also adds it to your sidebar if you have not messaged it yet.

Their web messages are posted in the Slack thread under their name and handled like a mention there. In Moyai, settings, approvals, previews, Computer, and stopping or deleting the session stay with the owner. In the Slack thread, they can also stop the running task with `!stop`. DM sessions and individual bot sessions are never shared this way.

## Install an individual bot

1. Open a bot you own and choose **Add to Slack**, beside **Settings**. Slack asks you to approve once, then brings you back to the chat. Your other bots in this workspace reuse that approval.
2. Tag the bot in a channel, or DM it. To add it to a public channel without leaving Moyai, choose **In Slack → Add a channel**. To take it out of a channel, remove it in Slack.

**Who can use it** in the bot's settings covers Moyai and Slack: only you, specific people, certain teams, or one of your organizations. Each person links their own Moyai account. People added in Slack before this was one setting keep their access there until you remove them, and a bot limited to **Only me** in Slack stays that way until you choose **Use this setting in Slack**.

A person with access can DM the bot or @mention it in a channel. Replies in the same channel thread continue that member’s conversation. Other channel members can see answers posted in the thread.

## Managed bots

Moyai sets managed apps' Events API URL to `https://<moyai-host>/hooks/slack/events?bot=<botId>`. The managed app uses its own signing secret. Keep this endpoint and the signed PNG route under `/hooks/slack/events/avatar/` reachable without interactive sign-in.

For an existing workspace app, update its manifest with the permissions below before reauthorizing. Moyai checks the delivery URL for older managed apps when their owner opens the bot's Slack settings and migrates it using the owner's manager grant. If **In Slack** shows **Update**, choose it and approve with the linked Slack account. A workspace admin may need to approve the permissions. While waiting, you can still change who can use the bot. After approval, choose **Update** again. Slack messages posted by a managed bot use its Moyai avatar automatically via `chat:write.customize`. Files it shares show the Slack app's own name and icon, because Slack does not let an upload set an avatar.

A managed bot also shares files and posts new channel messages through its own app, so it must be in the channel. Bots added before file sharing need their owner to choose **In Slack → Update** once. Until then their messages still work, but file uploads stop with a request to update. Moyai never posts them under its own name instead.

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
- `reactions:write` — Acknowledge thread controls with emoji reactions, and mark merged pull requests with a check mark on the message that started their session.
- `chat:write.customize` — Post web messages in Slack threads with the sender's name and avatar.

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
- `im:history` — Receive direct messages to the managed bot.
- `channels:history` — Receive replies in public channels the bot has joined.
- `groups:history` — Receive replies in private channels the bot has joined.
- `channels:join` — Join public channels the owner allows.
- `files:read` — Confirm that a file this bot shared reached its conversation.
- `files:write` — Share files as this bot.
- `users:read` — Check its own audience and answer `find_user` as this bot.
- `reactions:write` — Mark a merged pull request on the message that started its session.

### Workspace bot events

- `app_mention` — Receive mentions in channels.
- `message.im` — Receive direct-message prompts and controls.
- `message.channels` — Receive public-channel thread activity.
- `message.groups` — Receive private-channel thread activity.
- `agent_session_stopped` — Stop the running task when someone presses Slack's stop button. Uses the existing `chat:write` scope.

### Managed bot events

- `app_mention` — Route a mention to the corresponding Moyai bot.
- `message.im` — Handle direct messages to this bot.
- `message.channels` — Continue a sender’s public channel thread.
- `message.groups` — Continue a sender’s private channel thread.
