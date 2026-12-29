# Using Moyai day to day

Everyday features for people working in Moyai sessions: watching the sandbox desktop, skills and connectors, session search, bot chats and automations, and calling other models from scripts.

## Computer

In a Codex or Claude Code chat, use **Computer** to watch the sandbox desktop, take control, and return it to the harness. [Try a handoff or test the runner image](computer.md).

## Skills and connectors

Sign in with a linked LiteLLM account. Open **Skills** in the sidebar and select **Add skill** to see how to register a skill in LiteLLM Skills Hub. A LiteLLM proxy admin reviews submissions from internal users. After publication, select **Refresh** in Moyai.

Select a skill to preview it, then choose **Use in chat**. You can also type `/` to pick a skill or `@` to mention a connector. Check that its name appears in blue before sending.

In a regular chat, Claude Code and Codex can search for a relevant skill even if you don’t name it. A selected skill applies to that message. If a skill is missing, check access for the current LiteLLM team and confirm that the skill has a downloadable `SKILL.md`.

OpenSandbox sets `MOYAI_PUBLIC_URL` on new runners automatically. For a static runner, set it to the same HTTPS address as the Moyai server and restart the runner. It must be able to reach Moyai at that address.

## Session lookup

In an interactive chat, ACP harnesses that advertise HTTP MCP get a `sessions` MCP server with two read-only tools: `search_sessions` (title and conversation text search) and `read_session` (paged transcript reads). Both are scoped to the session owner: the harness can see exactly the sessions its user can already see, nothing more. Access is granted per turn with a run-scoped token that expires when the turn finishes, and bot turns never receive it. Ask the harness things like “find my session about the Helm migration and summarize what we decided.”

## Incognito chats and bots

Select the hat and glasses at the top right of Home before you send the first message. Only you can open an incognito chat, and your other sessions and bots can't find, read or message it. The same icon marks it in the session list, where it stays until you delete it. A chat stays incognito.

The menu beside the icon sets what the chat can use. You can't change it after the first message.

- **Personalized**, the default, uses your saved memory, past sessions, skills, connectors and personal instructions, like any other chat.
- **Unpersonalized** leaves all of those out, including Slack and 1Password. It can't save to memory either. It keeps your GitHub access, secrets, cloud access, and the instructions your organization and team admins set. Sessions it starts are unpersonalized too, but a bot it hands work to still uses its own memory and connectors.

To make a whole bot incognito, set **Privacy** to **Incognito** when you create it, or in its general settings later. The bot becomes personal, stops answering in Slack, and its past sessions are hidden too. Setting Privacy back to **Standard** affects new sessions only.

- An incognito chat can reach the sessions it starts, and they are incognito too. An incognito bot can search all of its own sessions.
- An incognito bot saves to its own memory as usual. An incognito chat saves only when you ask, because your other sessions can read your saved knowledge.
- An automation runs in its own sessions. They are incognito only if the automation belongs to an incognito bot.
- Incognito covers Moyai only. Your gateway's settings decide what it logs.

## Bots

A bot is a teammate with one job. **Bots** opens the last one you talked to, with your bots on the left and the selected bot's sessions under them. Moyai keeps one chat per user and bot. The ACP harness owns the conversation and resumes its native session.

- To make one, pick a name, an avatar, who can use it and its tools. Then tell it what you want. It writes its own job from your messages, which you can read and change in **Settings**.
- A bot has one **outcome**: what it is for, tracked as one number over time. The number is either a count of finished work per day, such as questions answered, or a reading, such as failing tests. The bot sets it from what you tell it. Choose **Outcome** at the top of its chat to see it, or tell the bot to track something else. A target is optional.
- A bot can work on a schedule, when an event arrives, or whenever someone asks. Anything on a schedule is listed under **Automations**.
- **Share** lets your team or everyone chat with a bot. Turn on **can edit it too** and they can also change its name, avatar and job, and pause or resume its scheduled runs. Their text applies to their own chats at once. Your chats, Slack replies and automations keep your version until you accept theirs in **Settings**.
- The three dots beside a bot rename it, change its avatar or job, share it, pause its scheduled runs or archive it. While paused, recurring runs are skipped, not saved up. Chats, events, one-time timers and **Run now** still work.
- Work the bot starts runs in its own session and reports back to the chat. ACP adapters that advertise HTTP MCP can call `delegate_task` for this. The runner must be able to reach `MOYAI_PUBLIC_URL`.

## Automations

- Select a bot under **Automations** to deliver results to the automation owner’s chat. The bot’s concurrent task limit covers manual, delegated and automated tasks. Set it to zero for chat only. Automations also enforce their own concurrency limit. An occurrence at capacity is skipped.
- **Share** in an automation's three-dot menu opens it to **My team** or **Everyone**. They can see its prompt, and edit, pause, resume and run it. The person who shared it and the person it runs as can also change who it is shared with, or remove it. A team automation stays with that team when people move.
- A shared automation runs with one person's access, shown as **Runs use**. If someone else changes what a run does, such as the prompt, trigger or model, later runs use that person's access. Changing the name or schedule, or pausing, does not. See [Automation credentials](automation-credentials.md#shared-automations).
- An automation without a bot can pick its own **harness** and **model**. The harness starts as the workspace default. Leave the model on **Workspace default** to follow the admin’s setting, read when each run starts. A bot brings its own harness and model, so these are not offered while one is selected.
- An automation can set a **condition script**: a bash script that runs in the run’s sandbox before the agent starts. Exit 0 starts the agent; any other exit (or a script that cannot run) ends the run as *condition not met* without a model call. The script runs in the workspace with the sandbox’s non-secret environment, so it can poll HTTP endpoints or inspect checked-out files, but turn credentials are withheld. It needs `MOYAI_RUNNER_BIND_PRIVATE_KEY`, like workspace preparation.

With Temporal enabled, Moyai reconciles cron automations into Temporal Schedules on startup and after edits. Grant the worker permission to manage schedules. Use the same timezone, task queue and signing secret across replicas. Replace all process-local schedulers together during an upgrade to avoid duplicate runs. Single-process mode uses Croner locally.

## Calling other models from scripts

In an interactive session with delegated LiteLLM access, the harness keeps its selected chat model. Scripts can use `MOYAI_LITELLM_BASE_URL` (already includes `/v1`) and `MOYAI_LITELLM_API_KEY` as a bearer token. These connect to a runner-local relay that checks the current turn and the user's model list for each request. A shared service account or a password login cannot grant script access.

Use `GET /models` to discover available models. Scripts can call any inference endpoint the gateway serves, including `/videos`, `/audio/speech` and `/rerank`. Provider passthroughs such as `/fal_ai` also work from the same host without `/v1`. LiteLLM decides which routes count as inference, so new endpoints need no Moyai update. Sign-in through your own identity provider carries the user's full gateway role, so for routes beyond chat, embeddings, images and transcription Moyai uses a one-hour LiteLLM key limited to inference (`key_type: llm_api`). Those users must be allowed to create keys: LiteLLM denies this to team members by default, so grant the team the `/key/generate` member permission. LiteLLM can also require `allowed_passthrough_routes` on the team for a passthrough. The key appears in LiteLLM as `moyai-scripts-…` and never enters the sandbox. MCP and gateway administration are never available here. Realtime WebSockets are not supported. Scripts handle their own output files. Use `generate_image` for a private preview in the transcript.
