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
| 4 | Only the automation's own turns qualify: its run, and the continuation after a child session that run started reports back. A timer wake, a GitHub watch or any other later turn in the same session gets no credentials. | Those other turns were not started by the automation and carry text the creator never wrote. A job that hands work to a child, such as a reproduction lane, could not write up the result, because nobody is there to send the next message. The creator's own chat already resumes with their access when a child they started reports back, and this is the same rule for a job with nobody at the keyboard. The child's result is outside text like the webhook or ticket the run already reads (decision 8), and the continuation holds no orchestration tools, so it cannot start or steer further sessions. This adds one turn and no new source. |
| 5 | An automation that runs a bot stays on the bot's rules: the connector tools the bot's owner selected, and none of the creator's other credentials. One exception: on a schedule, a bot set to **Your GitHub account** uses its owner's GitHub, so it can open pull requests. A bot automation's continuation after a child result is unchanged and gets no creator credentials. | The bot's tool list is a limit its owner chose. Picking a bot is how you run an automation with less access. A schedule runs only text its owner wrote, and the same job already had GitHub access as a recurring task in the bot's chat. A run started by a webhook or event never gets it, because other people can write that text. |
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

## Posting to Slack from an automation

1. Link your Slack profile to Moyai: send `link` in a DM with Moyai.
2. Make sure you and the Moyai app are both members of the channel.
3. Name the channel in the automation's instructions, for example "post the summary as a new top-level message in C0123456789". Use `send_message`, or `send_file` with `topLevel: true` for an image or file.

An automation has no originating thread, so it behaves like a private Moyai chat. It can post at the top of a shared channel that you and the app are both in. It cannot post to direct messages or to a channel that you and the app are not both in.

## Reducing access

- For work on untrusted input, such as a webhook anyone can call or events from a public repository, choose a bot for the automation and select only the tools it needs under **Settings → Tools → Manual** in that bot's chat.
- Keep secrets you would not want an unattended run to hold out of your personal secrets, or run the job from a bot.
- Disable or delete an automation to stop it. Disabling the creator's account stops their automations from holding credentials.

## For contributors

- Ask `runPrincipal(store, run)` in `packages/server/src/credentials/grants.ts` whose credentials a run may use. Do not branch on `run.initiatorSource === "automation"` to withhold a capability, and do not add a per-tool exception for automations.
- `automationTurn` says which runs are the automation's own. A continuation counts only when the server recorded it as one, in two steps. The orchestration route marks a child turn (`reportToParent.ownerTurn`) when an automation's task turn without a bot starts it, the same mark the owner's own full-access turn sets. When that child reports, `enqueueTaskFollowup` in `runtime/lifecycle.ts` checks the mark and that the run which started the child is the automation's task run, and only then records the continuation as the automation's.
- Only a plain child session carries the mark. A bot task started with `delegate_to_bot` does not, in an automation or in the owner's own chat, so its result resumes without credentials. Changing that is a separate decision about bot results.
- A continuation holds no orchestration tools and no peer ACP token, and the orchestration route refuses its run (`automationContinuation`). Keep both: the child's result is untrusted, and without them it cannot start or steer more sessions.
- `automationCreator` is the creator check. `activeCredentialGrant` calls it for every run-scoped grant, so a route that validates its grant there gets the recheck for free. A route with its own liveness check must call it on each request.
- A new tool that is given to a person's turn needs no extra work to reach automations. If it should not reach them, write the reason here first.
- Tests: `runs an automation's task turn with its creator's credentials and nothing after it` and `continues an automation as its creator when a child its task turn started reports back` in `gateway/login.test.ts`, and `an automation's task turn posts to Slack as its creator, only where the creator belongs` in `slack/tools.test.ts`. They cover the grants and the cases that must still be refused.

The threat model and the residual risk are in [Per-turn credential broker](credential-broker.md).
