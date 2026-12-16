# Connect Slack

Install the Moyai bot in your Slack workspace. You need a Moyai admin who can install Slack apps, and Moyai must be reachable on a public HTTPS hostname.

1. As a Moyai admin, open **Settings → Slack → Connect Slack**. Click **Create a preconfigured Slack app**, copy the **Client ID**, **Client Secret**, and **Signing Secret** from Slack's **Basic Information** page into Moyai, then choose **Save and connect** and approve the install. If the app is already configured, just approve the install in Slack.
2. Slack uses OAuth v2 and the HTTP Events API. The app's OAuth redirect ends in `/api/admin/integrations/slack/oauth/callback`; the Events API request URL ends in `/hooks/slack/events`. Both use Moyai's public HTTPS hostname. Slack must be able to POST to the events URL without interactive sign-in. If Slack cannot verify the URL during setup, retry verification in **Event Subscriptions** after saving the app credentials in Moyai.
3. Invite the bot to a channel and @mention it. Follow the account-link prompt if needed, then @mention it again and check for a thread reply.
