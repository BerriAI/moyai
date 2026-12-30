# Automation credentials

An automation's run acts as the person who created it. It can do what that person can do in their own Moyai chat. This page records the product decisions behind that rule, how to use it, and how to change code around it.

## The rule

When an automation starts, Moyai checks one thing: is the stored creator still valid? Valid means the creator still owns the automation, is not disabled, and is in the same team as the run. If so, the run holds the creator's credentials. If not, the run holds none.

There is no list of tools that automations may use. A tool that works in the creator's chat works in their automation.

## Product decisions

| # | Decision | Why |
| --- | --- | --- |
| 1 | An automation's run acts as its creator, for every trigger: schedule, webhook, Slack mention and GitHub event. | Automations had a separate identity that was refused every tool until someone wrote an exception for it. Each new tool was missing in automations, and runs reported success while unable to do their job. The same job already ran with full access as a recurring task inside a chat, so the limit moved the work without protecting it. |
| 2 | The creator is the one saved on the automation. Nothing in a webhook body or event can change who the run acts as. | Incoming data is not identity. |
| 3 | The creator is rechecked when the run starts and on every use of a credential that acts for them: gateway, Slack, GitHub, session search, 1Password and cloud tokens. | A person who leaves, is disabled or changes team stops having runs act for them, including a run already in progress. |
| 4 | Only the automation's own run qualifies. A later wake-up or a result message in the same session gets no credentials. | Those turns were not started by the automation and carry text the creator never wrote. |
| 5 | An automation that runs a bot stays on the bot's rules: the connector tools the bot's owner selected, which run on the owner's sign-in, and the bot's own secrets. It gets none of the creator's other credentials, including their personal secrets. One exception: on a schedule, a bot set to **Your GitHub account** uses its owner's GitHub, so it can open pull requests. | The bot's tool list is a limit its owner chose. Picking a bot is how you run an automation with less access. A schedule runs only text its owner wrote, and the same job already had GitHub access as a recurring task in the bot's chat. A run started by a webhook or event never gets it, because other people can write that text. |
| 6 | Model calls stay on the shared service credential, not the creator's own gateway login. | A scheduled job keeps running when the creator's sign-in has expired. Without a current sign-in the run still starts, but without connector tools, skills or image generation. |
| 7 | Child sessions an automation starts keep today's behavior: the creator's connector tools, not their secrets or GitHub access. | Unchanged by this decision. Revisit separately if a job needs it. |
| 8 | Accepted risk: an automation started by an outside event reads outside text while holding its creator's secrets, GitHub access and Slack. | The owner chose one rule for all triggers over a second, limited mode. The guidance below covers how to reduce the exposure. |

## What a run gets

With a valid creator and no bot:

- The creator's personal secrets, as `MOYAI_SECRET_<NAME>`
- GitHub: repository checkout, the `github_*` tools and `open_pull_request`, limited to repositories the creator can reach
- Slack tools, when the creator has linked their Slack profile
- Skills Hub skills, image generation and calls to other models
- Connector (MCP) tools, session search, browser and desktop use, 1Password, cloud access, knowledge

## What a bot's run gets

A bot holds its own access, so its automation needs nothing else from the person who made it:

- The bot's own secrets, as `MOYAI_SECRET_<NAME>`. Its owner adds them under **Settings → Secrets** in the bot's chat.
- The connector tools its owner selected, through the owner's sign-in. A new bot starts with none.
- GitHub as the Moyai GitHub App, on repositories the owner can see. Changes also need the owner's own write access. This is the default for a new bot. The App's tools cover issues, comments, reviews and existing pull requests. They can't clone a private repository or open a pull request. For a schedule that does either, set **GitHub for automations** to **Your GitHub account**.
- Slack through the bot's own Slack app, when it has one.

The bot's secrets go to every admitted run of its automations, whatever triggered it, and to its owner's own chats with it. They never go to a teammate's chat with a shared bot, a task someone else or another bot delegates, a later wake or result message in an automation's session, or a run whose automation, bot or owner is no longer valid. Archiving a bot keeps them, and deleting it deletes them.

Bots made before these defaults keep their saved settings.

## Posting to Slack from an automation

1. Link your Slack profile to Moyai: send `link` in a DM with Moyai.
2. Make sure you and the Moyai app are both members of the channel.
3. Name the channel in the automation's instructions, for example "post the summary as a new top-level message in C0123456789". Use `send_message`, or `send_file` with `topLevel: true` for an image or file.

An automation has no originating thread, so it behaves like a private Moyai chat. It can post at the top of a shared channel that you and the app are both in. It cannot post to direct messages or to a channel that you and the app are not both in.

## Shared automations

An automation can be shared with certain teams or an organization. Sharing gives people control of the automation, never the access of the person it runs as.

- Whoever last changed what a run does is the person it runs as (`ownerId`). That covers the prompt, condition script, bot, trigger, filter, harness, model and sandbox. An edit that moves it must name the version it was made from (`expectedUpdatedAt`), so nobody takes on a change they have not seen. A teammate's text therefore never runs with someone else's secrets, GitHub or Slack.
- Changing the name, schedule times or concurrency, pausing, resuming and **Run now** leave that person in place, because the same work runs either way.
- **Run with my access** takes over without changing the work, for example when the person it runs as leaves.
- When the person changes, a run still waiting to start is stopped, so the new person's condition script never runs in the previous person's workspace. A run in progress loses its credentials at its next check, and a webhook gets a new token. The old token could otherwise send tasks to the new person's access.
- Made private by the person it runs as, it is theirs alone. If the person who shared it stops sharing instead, both keep access until the sharer takes it over or leaves the teams or organization it was shared with, or the person it runs as makes it only theirs.
- Whoever last chose who it is shared with counts as the person who shared it. If the person it runs as shares it again, an earlier sharer becomes a member like any other.
- A run belongs to the person it ran as, so only they see its session and any error it reported. When the person changes, the automation’s last result is cleared. Others who choose **Run now** learn only whether it started, and cannot start it once that person’s account is disabled or removed.
- An automation that runs a bot keeps the bot owner's access. Other people can rename, reschedule, pause and run it. Changing what it does depends on whether the bot is [set up to be lent](#lending-a-bot).
- An automation that runs an incognito bot, or belongs to a bot's outcome, cannot be shared.

### Lending a bot

A bot is lent when its owner has picked its connectors under **Settings → Tools → Manual** and set its GitHub to the Moyai GitHub App. New bots start that way. A bot on all connectors or on its owner's GitHub account was never lent, so other people can't change the work of an automation that runs it.

- People a lent bot's automation is shared with can change its prompt, condition script, trigger and filter. The person it runs as, the bot, its secrets and its connectors stay the same. Each edit must name the version it was made from (`expectedUpdatedAt`).
- **Accepted risk:** anyone who can edit it can make it use, or print, everything the bot can reach. That is its secrets, its connector tools through the owner's sign-in, the GitHub App on repositories the owner can see, its Slack app, its instructions and its memory, including anything added later. The share dialog and the editor say so.
- They get no more than that. A run whose work someone else wrote can't hand work to the owner's other bots, see the owner's other automations or outcomes, or use the owner's team and organization memory. If the owner replies in that run's session, the reply runs without their own secrets, GitHub or tools, because the other person's work still fills its history and workspace. For the same reason that session can't be continued with another harness.
- The automation records who last changed it (`editedBy`), and each run records it when it starts. A run with no readable record counts as someone else's. So does each task it starts. A run of the owner's own work that is still waiting is stopped when someone else changes the automation and it has a condition script.
- The bot can't be widened to all connectors or its owner's GitHub account, and the automation can't be moved to something else unseen, until its owner opens the automation and saves the version shown.
- Choosing another bot or Moyai still moves the automation to the access of whoever chose it.
- Only the person it runs as can turn on a webhook with a token, because only they are shown it.

## Reducing access

- For work on untrusted input, such as a webhook anyone can call or events from a public repository, choose a bot for the automation and select only the tools it needs under **Settings → Tools → Manual** in that bot's chat.
- Keep secrets you would not want an unattended run to hold out of your personal secrets, or run the job from a bot and give the bot only the secrets that job needs. A bot's secrets reach its webhook and event runs too, which read text other people can write.
- Disable or delete an automation to stop it. Disabling the creator's account stops their automations from holding credentials.

## For contributors

- Ask `runPrincipal(store, run)` in `packages/server/src/credentials/grants.ts` whose credentials a run may use. Do not branch on `run.initiatorSource === "automation"` to withhold a capability, and do not add a per-tool exception for automations.
- Ask `secretsBot(store, run)` which bot's own secrets a run holds. The rule itself is `BotPolicy.canHoldSecrets`.
- `BotPolicy.lends` decides whether other people may change a bot automation's work. `BotPolicy.lentOut` marks a session that began with work someone else wrote. A tool that reads or does something with the bot owner's wider access must refuse it there.
- `automationCreator` is the creator check. `activeCredentialGrant` calls it for every run-scoped grant, so a route that validates its grant there gets the recheck for free. A route with its own liveness check must call it on each request.
- A new tool that is given to a person's turn needs no extra work to reach automations. If it should not reach them, write the reason here first.
- Tests: `runs an automation's task turn with its creator's credentials and nothing after it` in `gateway/login.test.ts`, and `an automation's task turn posts to Slack as its creator, only where the creator belongs` in `slack/tools.test.ts`. They cover the grants and the cases that must still be refused.

The threat model and the residual risk are in [Per-turn credential broker](credential-broker.md).
