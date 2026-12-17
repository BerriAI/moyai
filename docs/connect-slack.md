# Connect Slack

Install the Moyai bot in your Slack workspace. You need a Moyai admin who can install Slack apps, and Moyai must be reachable on a public HTTPS hostname.

1. As a Moyai admin, open **Settings → Slack → Connect Slack**. Click **Create a preconfigured Slack app**, copy the **Client ID**, **Client Secret**, and **Signing Secret** from Slack's **Basic Information** page into Moyai, then choose **Save and connect** and approve the install. If the app is already configured, just approve the install in Slack.
2. Slack uses OAuth v2 and the HTTP Events API. The app's OAuth redirect ends in `/api/admin/integrations/slack/oauth/callback`; the Events API request URL ends in `/hooks/slack/events`; the Interactivity request URL ends in `/hooks/slack/interactive`. All use Moyai's public HTTPS hostname. Slack must be able to POST to the hook URLs without interactive sign-in. If Slack cannot verify the URL during setup, retry verification in **Event Subscriptions** after saving the app credentials in Moyai.
3. If your Slack app predates the one-tap agent, model, and profile controls, enable **Interactivity & Shortcuts** on the app and set its request URL to `/hooks/slack/interactive` on the same hostname (the preconfigured manifest in Moyai's Slack dialog already includes it). Without it, Slack marks the bot's buttons with a warning icon and taps never reach Moyai.
4. Invite the bot to a channel and @mention it with a task. Follow the account-link prompt if needed, then check the thread for a reply. If you sent a command, send it again after linking.
