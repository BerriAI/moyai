# Connect Slack

Install the Moyai bot in your Slack workspace. You need a Moyai admin who can install Slack apps, and Moyai must be reachable on a public HTTPS hostname.

1. As a Moyai admin, open **Settings → Slack → Connect Slack**. Click **Create a preconfigured Slack app**, copy the **Client ID**, **Client Secret**, and **Signing Secret** from Slack's **Basic Information** page into Moyai, then choose **Save and connect** and approve the install. If the app is already configured, just approve the install in Slack.
2. Slack uses OAuth v2 and the HTTP Events API. The app's OAuth redirect ends in `/api/admin/integrations/slack/oauth/callback`; bot installs from chat use a second redirect ending in `/api/integrations/slack/bots/callback` — both must be listed under the app's **Redirect URLs**, or Slack shows "redirect_uri did not match any configured URIs" when a bot owner clicks **Add to Slack**. The Events API request URL ends in `/hooks/slack/events`; the Interactivity request URL ends in `/hooks/slack/interactive`. All use Moyai's public HTTPS hostname. Slack must be able to POST to the hook URLs without interactive sign-in. If Slack cannot verify the URL during setup, retry verification in **Event Subscriptions** after saving the app credentials in Moyai.
3. For an existing Slack app, open **Interactivity & Shortcuts** and enable **Interactivity**. Set both **Request URL** and **Options Load URL** to Moyai’s public HTTPS address followed by `/hooks/slack/interactive`. Save your changes. New apps created through Moyai already have both URLs.
4. Invite the bot to a channel and @mention it with a task. Follow the account-link prompt if needed, then check the thread for a reply. Agent prompts like `/review` resume automatically. Send Slack controls like `!model` again after linking.
5. In that thread, send `@Moyai !model` and type a provider or model name in the menu. Choose a result and tap **Save** to use it on the next turn. Use `@Moyai !agent` to search agents. To try profile search, save your current settings with `@Moyai !profile save fast`, then send `@Moyai !profile` and search for `fast`. If menus stay empty, check **Options Load URL**. If **Save** fails, check **Request URL**.

## Install an individual bot

In the workspace app’s **OAuth & Permissions**, check both redirect URLs in step 2 and the `app_configurations:write` and `managed_apps:install` user token scopes. If Slack prompts for a reinstall after a scope change, have an admin complete it.

1. Open a bot you own and go to **Settings → Slack**. Link your Slack profile and choose **Authorize**. You can reuse that authorization for your other bots in this workspace.
2. Choose **Add to Slack**. For an older mention-only install, choose **Update app** to enable DMs, thread replies and channel selection on the existing app.
3. Use **Select channels** to approve and join public channels in this workspace. Use `/invite` in Slack for private channels. **Allowed channels** controls future joins.
4. Choose the Slack members who can use this bot. Each person links their own Moyai account. This grants access in Slack only. Set **Who can message** to **Only me** to pause sharing.

An authorized member can DM the bot or @mention it in a channel. Replies in the same channel thread continue that member’s conversation. Other channel members can see answers posted in the thread.
