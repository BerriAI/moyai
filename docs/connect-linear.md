# Connect Linear

Moyai can run as an agent in Linear, so people can assign issues to it or @mention it in a comment. Each issue gets one Moyai session. The bot an admin picks does the work as that admin, and its progress, questions and final answer show up in the issue's agent panel.

You need PostgreSQL, a persistent `MOYAI_SESSION_SECRET`, and a public HTTPS URL for Moyai.

## 1. Create the Linear app

1. In Linear, open **Settings → API → OAuth applications** and create an application.
2. Set the callback URL to `https://<moyai>/api/integrations/linear/callback`.
3. Turn on **Webhooks**. Set the webhook URL to `https://<moyai>/hooks/linear` and select **Agent session events**.
4. Give the app the name and icon people should see when they assign issues to it.
5. Copy the client ID, client secret and webhook signing secret.

Linear must be able to POST to `/hooks/linear` without interactive proxy authentication.

## 2. Configure Moyai

Set these on the server and restart it:

```sh
LINEAR_CLIENT_ID=...
LINEAR_CLIENT_SECRET=...
LINEAR_WEBHOOK_SECRET=...
```

The Linear integration stays off unless all three are set.

## 3. Install it in a workspace

1. In Moyai, open **Settings → Connections** and choose **Install in Linear** on the Linear row. Only admins see this.
2. Pick an enabled bot that you own. Issues run with that bot's instructions, model and tools, as you.
3. Approve the install in Linear. You need to be a Linear workspace admin.
4. Optional: under **Linear tools**, add Linear to your AI gateway and sign in. Moyai can then search and update other issues as you.

Moyai now appears as an assignee and in @mentions. You can change the bot or remove the workspace from the same row in **Settings → Connections**.

## How it behaves

- **Assigning an issue or @mentioning Moyai** starts a background task for the bot. Moyai posts a thought within a few seconds, links the Moyai session, shows tool steps as they happen, and posts the bot's final message as its reply.
- **Replying in the agent session**, or delegating the same issue again, continues that issue's session. If a turn is already running, the reply waits for it.
- **Stop** in Linear interrupts the running turn.
- **Approvals** show as a question in Linear with a link to approve or deny in Moyai.
- Issue text goes to the bot as untrusted context, not as instructions.
