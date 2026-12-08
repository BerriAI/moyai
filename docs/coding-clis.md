# Chats that run on Codex, Claude Code or OpenCode

A chat can run on a coding CLI instead of Moyai's built-in agent. On the new-chat
page the agent follows the model: an Anthropic model runs on Claude Code, an OpenAI
model on Codex and any other model on OpenCode. The Agent select next to the model
shows that choice and lets the person pick another, including the built-in agent;
picking a different model follows the model again.

The choice is saved on the session (`moyai_sessions.harness`) and does not change
afterwards, so a later message sent with another model stays on the same CLI.
Sessions created without `harness`, such as those from Slack, automations or the
API, run the built-in agent. `GET /api/me` lists the available CLIs in `harnesses`.
The list is empty unless computers run on Modal. With an empty list no Agent select
is shown, and creating a CLI session returns 422.

## How a turn runs

The CLI runs inside the chat's computer, so its shell, file edits, planning and
conversation history are the CLI's own. Moyai adds no tools to it; MCP servers come
from the person's LiteLLM gateway connection (see [MCP servers](#mcp-servers)).

1. The worker activity `moyai_harness_turn_v1` (`native/src/moyai/harness_turn.py`)
   starts `/opt/moyai/harness_runner.py` in the computer and sends it the prompt.
2. The runner (`native/harness_runner.py`) drives the CLI through the LiteLLM
   harness SDK and points the CLI's model endpoint at itself.
3. Each model request the CLI makes is written to the runner's standard output.
   The worker sends it to the gateway through the same admitted, accounted path as
   the built-in agent's requests and streams the response back over standard input.

No gateway credential enters the computer. The session's model always replaces
whatever model name the CLI sent. Codex calls the Responses route, Claude Code the
Anthropic Messages route and OpenCode Chat Completions; the gateway translates
between providers.

The CLI keeps its conversation under `~/.cache/litellm-harness` in the computer and
the runner keeps its resume state in `~/.moyai/harness.json`, so a follow-up message
continues the same CLI conversation, including after the computer is restored from
a snapshot.

## Attachments

A coding CLI takes an attachment as a file on its own disk: Codex with `--image <file>`,
OpenCode with `--file <file>`, Claude Code with a path named in the prompt. So before the
turn starts the worker writes each file or image uploaded with the message to
`/workspace/attachments/<upload id>/<file name>` in the computer and adds those paths to
the prompt it sends the CLI. The CLI opens them with its own file and image reading. The
saved message stays what the person wrote.

## MCP servers

Each CLI uses its own MCP support. A LiteLLM gateway connection selected for the chat
appears to the CLI as one MCP server named `litellm_<first 8 characters of the
connection id>`, at an address on the runner inside the computer. The runner passes
each MCP request to the worker the same way it passes model requests, and the worker
sends it to the gateway's `/mcp` endpoint as that person, through the same gateway
client the built-in agent uses. The credential stays on the worker. The gateway
decides which MCP servers and tools the person gets.

The runner tells each CLI about the server where that CLI reads it: Claude Code from
`/etc/claude-code/managed-mcp.json`, Codex from `/etc/codex/config.toml`, OpenCode
from an option the LiteLLM SDK passes to it.

- MCP tool calls run without Moyai's approval step, like the CLI's own shell.
- A connection set to read-only, or limited to named tools, is not offered to a CLI,
  because the worker forwards MCP calls without inspecting them.
- A reply is passed back whole once the gateway has finished it, and the gateway
  client allows 30 seconds for it.
- Only gateway connections are offered. Connections Moyai holds itself, such as a
  GitHub or Slack sign-in, are not.

## What the chat shows

Text, tool calls and tool results appear live and in the saved work timeline. Text
arrives one block at a time, as each CLI reports it. Stop ends the turn at once; the
worker then closes the runner's input, which stops the CLI within about 20 seconds.

## Cost

Responses and Chat Completions streams carry their cost. The gateway's Messages
stream does not, so Claude Code's requests are priced by the existing gateway
receipt recovery (`LITELLM_SPEND_RECOVERY_ENABLED`, on by default) about a minute
after they finish. See [inference cost capture](inference-cost-capture.md).

## Image

`native/src/moyai/tools/coding_clis.py` adds the three CLIs to the workspace image
from the locked `tools/package.json`, plus a small Python environment with the
LiteLLM SDK for the runner. OpenCode's plugin package is installed at build time
because OpenCode otherwise installs it during a chat's first turn and stalls that
turn for about a minute.

## Limits

- Private repository checkout and the connections Moyai holds itself are not
  available to the CLI yet.
- A message sent while a turn runs waits for the next turn; it does not steer the CLI.
- A turn is not retried. If the worker restarts mid-turn, the turn fails.
- With OpenCode, a shell command already running when Stop is pressed keeps running
  in the computer until it ends. Codex and Claude Code end theirs.
