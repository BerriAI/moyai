# Connect Slack

Install the Moyai bot in your Slack workspace. You need a Moyai admin who can install Slack apps, and Moyai must be reachable on a public HTTPS hostname.

1. As a Moyai admin, open **Settings → Slack → Connect Slack**. Click **Create a preconfigured Slack app**, copy the **Client ID**, **Client Secret**, and **Signing Secret** from Slack's **Basic Information** page into Moyai, then choose **Save and connect** and approve the install. If the app is already configured, just approve the install in Slack.
2. Slack uses OAuth v2 and the HTTP Events API. The app's OAuth redirect ends in `/api/admin/integrations/slack/oauth/callback`; the Events API request URL ends in `/hooks/slack/events`; the Interactivity request URL ends in `/hooks/slack/interactive`. All use Moyai's public HTTPS hostname. Slack must be able to POST to the hook URLs without interactive sign-in. If Slack cannot verify the URL during setup, retry verification in **Event Subscriptions** after saving the app credentials in Moyai.
3. For an existing Slack app, open **Interactivity & Shortcuts** and enable **Interactivity**. Set both **Request URL** and **Options Load URL** to Moyai’s public HTTPS address followed by `/hooks/slack/interactive`. Save your changes. New apps created through Moyai already have both URLs.
4. Invite the bot to a channel and @mention it with a task. Follow the account-link prompt if needed, then check the thread for a reply. Agent prompts like `/review` resume automatically. Send Slack controls like `/model` again after linking.
5. In that thread, send `@Moyai /model` and type a provider or model name in the menu. Choose a result and tap **Save** to use it on the next turn. Use `@Moyai /agent` to search agents. To try profile search, save your current settings with `@Moyai /profile save fast`, then send `@Moyai /profile` and search for `fast`. If menus stay empty, check **Options Load URL**. If **Save** fails, check **Request URL**.

## Watch a channel

To make the bot the channel's first responder, send `@Moyai /watch` followed by optional instructions, for example `@Moyai /watch triage and fix, then reply with ✅ when done`. From then on, every new top-level message in that channel starts a session for you in the message's thread, opened with your instructions plus the message itself. Messages that tag the bot keep the normal mention flow, bot posts and thread replies are ignored, and anyone can keep a message to themselves by starting it with `!aside` or `(aside)`.

Sessions created by a watch run under the watcher's Moyai account, so the watcher must stay linked; unlinking disables the watch. One watch exists per channel, only its creator can change or remove it, and `@Moyai /unwatch` stops it.
