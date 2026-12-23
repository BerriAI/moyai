# Connect Jira

People can assign Jira Cloud work items to Moyai or @mention it in a comment. Each person gets one Moyai session per work item. Moyai shows its status in Jira's agent panel and posts its answer as a comment.

Moyai needs PostgreSQL, a persistent `MOYAI_SESSION_SECRET`, and a public HTTPS address Atlassian can reach. Jira Data Center isn't supported.

## Connect a Jira site

1. In Moyai, open **Integrations**, choose **Connect** next to Jira, then **Connect Jira**. You need to be a Moyai admin.
2. Install Moyai on your Jira site. You need to be a Jira admin.
3. Return to Moyai and choose **Finish connecting your site**. The bot you pick handles requests from people without a matching Moyai account.
4. Optional: under **Jira tools**, add Jira to your AI gateway and sign in. Moyai can then search and update other work items as you.
5. Comment `@Moyai` on a work item.

**Whose access it uses.** If the person's work email matches exactly one Moyai account with a verified email, the work runs in their own session with their GitHub access and connectors. On single sign-on deployments the person also needs an active Moyai sign-in; without one there is no access to lend. Everyone else gets the bot you picked, which can answer but has no GitHub access. Jira hides some people's email, and they get the bot too.

**Disconnect** stops Moyai from answering. To remove the app completely, uninstall it in Jira's app settings too.

## Publish the Jira app

This is for whoever runs the shared Moyai app, not for each customer. The app is in `integrations/jira-forge`.

1. Run `forge register` to fill in `app.id`, and set `remotes.baseUrl` to the public Moyai address.
2. Run `forge deploy`, then create an install link in the Atlassian developer console.
3. Set `JIRA_FORGE_APP_ID` to the full app ID (`ari:cloud:ecosystem::app/...`) and `JIRA_FORGE_INSTALL_URL` to the install link, then restart Moyai.

Atlassian sends work to `/hooks/jira/a2a` and installs to `/hooks/jira/installed`. Let both through your access proxy without interactive sign-in. Moyai checks Atlassian's signature on every request.

A Forge app has one fixed address, so today one app serves one Moyai.
