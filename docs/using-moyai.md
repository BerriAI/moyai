# Using Moyai

Everyday features of a Moyai session: skills, connectors, session lookup, and bot chats. See also [Computer](computer.md), the [macOS desktop app](desktop.md), and [Slack and Microsoft Teams](chat-apps.md).

## Skills and connectors

Sign in with a linked LiteLLM account. Open **Skills** in the sidebar and select **Add skill** to see how to register a skill in LiteLLM Skills Hub. A LiteLLM proxy admin reviews submissions from internal users. After publication, select **Refresh** in Moyai.

Select a skill to preview it, then choose **Use in chat**. You can also type `/` to pick a skill or `@` to mention a connector. Check that its name appears in blue before sending.

In a regular chat, Claude Code and Codex can search for a relevant skill even if you don’t name it. A selected skill applies to that message. If a skill is missing, check access for the current LiteLLM team and confirm that the skill has a downloadable `SKILL.md`.

OpenSandbox sets `MOYAI_PUBLIC_URL` on new runners automatically. For a static runner, set it to the same HTTPS address as the Moyai server and restart the runner. It must be able to reach Moyai at that address.

## Session lookup

In an interactive chat, ACP harnesses that advertise HTTP MCP get a `sessions` MCP server with two read-only tools: `search_sessions` (title and conversation text search) and `read_session` (paged transcript reads). Both are scoped to the session owner: the harness can see exactly the sessions its user can already see, nothing more. Access is granted per turn with a run-scoped token that expires when the turn finishes, and bot turns never receive it. Ask the harness things like “find my session about the Helm migration and summarize what we decided.”

## Bot chats and automations

Open **Bots → Chat** to resume your private conversation with a bot. Moyai keeps one chat per user and bot. The ACP harness owns the conversation and resumes its native session. Bot instructions apply on each turn.

- **Run in background** starts a separate session with its own workspace. Give it the context it needs. ACP adapters that advertise HTTP MCP can also call `delegate_task` during a bot chat. The runner must be able to reach `MOYAI_PUBLIC_URL`.
- The chat receives the task link and its first turn’s result. Open a task to continue working in its session.
- Select a bot under **Automations** to deliver results to the automation owner’s chat. The bot’s concurrent task limit covers manual, delegated and automated tasks. Set it to zero for chat only. Automations also enforce their own concurrency limit. An occurrence at capacity is skipped.

With Temporal enabled, Moyai reconciles cron automations into Temporal Schedules on startup and after edits. Grant the worker permission to manage schedules. Use the same timezone, task queue and signing secret across replicas. Replace all process-local schedulers together during an upgrade to avoid duplicate runs. Single-process mode uses Croner locally.
