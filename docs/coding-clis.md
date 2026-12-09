# Chats that run on Codex, Claude Code or OpenCode

A chat can run on a coding CLI instead of Moyai's built-in agent. On the new-chat
page the Agent select next to the model starts on the built-in agent and lets the
person pick Codex, Claude Code or OpenCode. The pick stays when they change the
model.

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
2. The runner (`native/harness_runner.py`) drives the CLI through the interface its
   maker supports for products: Claude Code through the Claude Agent SDK, Codex
   through the Codex SDK for Python (which starts `codex app-server`), and OpenCode
   through its own server (`opencode serve`).
3. The CLI makes its own model requests, to Moyai's model broker
   (`POST /broker/native/v1/...`). The worker gives the runner the broker's address
   and a key for this turn, and the runner sets them as the CLI's base URL and API
   key: `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` for Claude Code, a model
   provider with `base_url` and `env_key` for Codex, and a provider with `baseURL`
   and `apiKey` for OpenCode. The broker puts each request through the same
   admission and accounting as the built-in agent's and sends it on with the
   gateway's key.

The gateway's key never enters the computer. The turn's key is the turn's authority,
encrypted, so the computer can neither read nor change it. The broker checks on every
request that the turn is still running, so the key stops working when the turn ends
or is stopped. While the turn runs, anything in the computer can use the key to make
model requests, and could send it elsewhere. Such requests are billed like the CLI's
own and count against the turn's request limit where one is set
(`MAX_AGENT_ITERATIONS`; there is none by default).

The broker replaces the model name in each request with the session's and sends the
rest of the request on as the CLI wrote it. Codex calls the Responses route, Claude
Code the Anthropic Messages route and OpenCode Chat Completions; the gateway
translates between providers. A request the broker refuses is answered with a 403,
which ends the CLI's turn; where the turn reached its request limit or lost its
access, the answer says so. An answer may take as long as the model keeps writing:
the broker ends a request only when the model has been silent for
`MOYAI_MODEL_TIMEOUT`. When the CLI is stopped while an answer is being streamed, the
broker ends that request at the gateway with the next piece the model writes.

### The computer must reach the broker

The CLI is given `MOYAI_GUEST_BROKER_URL`, the address guest computers already reach
the broker by. It must be set, to an HTTPS address, for a chat to run on a coding CLI:
without it a CLI turn fails at once, before a computer is made, and the worker's log
says which setting is missing. The workers' own address for the broker
(`MOYAI_BROKER_URL`) is never given to a CLI, because it may ask for a sign-in a
computer does not have. A Modal computer reaches public addresses only, so the address
must be a public one. On the way to `/broker/native/v1/`:

- nothing may ask for a sign-in the computer does not have, such as a Cloudflare Access
  service token;
- a request body as large as a model request must pass, and the answer must not be
  buffered;
- a connection must be allowed to stay silent for as long as a model takes to start
  answering.

Where the computer cannot reach the address, the person is not told why. In a test
with an address that refused connections, a Claude Code turn and an OpenCode turn each
failed after about three minutes, with the ordinary failed-turn message and the reason
in the worker's log. Codex tried again once a minute until the turn was stopped.

Each CLI keeps its conversation where it normally does in the computer (`~/.claude`,
`~/.codex`, `~/.local/share/opencode`) and reads the settings it normally reads,
including a repository's own `CLAUDE.md`, `AGENTS.md` or `opencode.json`. The runner
keeps only the id of that conversation, in `~/.moyai/cli-session`, so a follow-up
message continues the same CLI conversation, including after the computer is
restored from a snapshot.

## Attachments

A coding CLI takes an attachment as a file on its own disk. So before the turn starts
the worker writes each file or image uploaded with the message to
`/workspace/attachments/<upload id>/<file name>` in the computer and adds those paths to
the prompt it sends the CLI. The CLI opens them with its own file and image reading. The
saved message stays what the person wrote.

## Messages sent while a turn runs

A message sent while a turn runs waits for the next turn, as in every chat, unless the
person sends it with Send now. Then it goes to the CLI's own steering: the Claude Agent
SDK's streaming input, Codex's `turn/steer`, and a prompt to OpenCode's busy session. When
it reaches the model is that CLI's logic, the same as in its terminal.

1. While the turn runs, the worker checks every two seconds for messages sent since it
   started, writes their attachments to the computer and sends each one to the runner.
2. The runner passes it to the CLI and reports whether the CLI took it.
3. A message the CLI took is marked accepted and saved in the turn's conversation at that
   point, and the turn's answer covers it. If it arrives while the CLI writes its final
   answer, the CLI answers it next and the turn lasts until it has. The saved answer
   holds every answer the CLI wrote in the turn.
4. A message the CLI did not take, because its turn had ended, stays saved and runs as
   the next turn.
5. If the turn fails, a message it had taken ends with it and does not run again. One it
   had not taken runs as the next turn.

A message does not interrupt a command the CLI is running; the CLI reads it when the
command returns. Stop does interrupt.

## Questions a CLI asks the person

Claude Code and OpenCode each have a tool for asking the person a multiple-choice
question. When the CLI calls it, the turn ends and the chat waits with the form the
built-in agent's questions use. The person picks choices or writes their own answer, and
that answer starts the next turn, which gives it to the CLI. Nothing runs in the computer
while the chat waits, so the person can take as long as they need.

- **Claude Code** asks with `AskUserQuestion`. The runner uses what the Claude Agent SDK
  documents for a person who may take long: a `PreToolUse` hook defers the call, Claude
  Code ends its turn and keeps the call in its saved conversation, and the next turn
  starts Claude Code with no prompt and answers that same call. The model gets the answer
  as the tool's result.
- **OpenCode** asks with `question`. OpenCode holds a question only in its server's memory,
  and the server ends with the turn. So the runner dismisses the question, which ends
  OpenCode's turn, and the next turn sends the answers as the person's message, in the
  words OpenCode's tool answers with. The model sees the dismissed call, then the answers.
  Only `build`, the agent the person talks to, is offered the tool. A subagent is not,
  as in OpenCode's own defaults: its question would reach nobody and hold its task.
- **Codex** offers its question tool only in plan mode, and its SDK gives the program
  running it no way to answer. Codex asks in its answer and the person replies with an
  ordinary message.

What else to know:

- The form takes one to ten questions with two to six choices each. A header has up to 25
  characters, a choice label 50, a question 500 and a choice's description 200, and no
  header or label repeats. A question that does not fit is written into the turn's answer
  as text, and the person replies with an ordinary message.
- The question is the form's to show. It does not appear as a tool row in the work timeline.
- Text a CLI writes before its question shows while the turn runs and is not kept in the
  chat, the same as with the built-in agent's questions. A waiting turn saves no answer.
- If the person stops the waiting turn and sends a new message, the CLI answers that
  message. Claude Code drops the question it kept and tells the model the call has no result.
- A message the person sends while the CLI writes the reply that asks is taken by the CLI.
  Claude Code then drops the question and answers the message. OpenCode leaves the message
  unanswered: the chat waits on the question, and the model reads the message with the answer.
- Claude Code keeps one deferred call. A second `AskUserQuestion` call in the same reply
  is refused with a note to ask everything in one call.
- A computer restored from before the question has no call waiting in Claude Code. The
  runner gives Claude Code 30 seconds to take the call up, then sends the answer as a
  message.
- Claude Code offers `AskUserQuestion` only to a program it can ask for permission, and
  with that it also offers plan mode. Nobody is connected to approve a plan, so
  `EnterPlanMode` and `ExitPlanMode` are left out.
- The runner is part of the computer's image, so a chat whose computer was made before
  this change keeps asking in text. A question and its answer both need a worker with this
  change. During a rolling release, a question that reaches an earlier worker ends the turn
  with an empty answer, and an answer that reaches one runs the CLI with an empty prompt.

## MCP servers

Each CLI uses its own MCP support. A LiteLLM gateway connection selected for the chat
appears to the CLI as one MCP server named `litellm_<first 8 characters of the
connection id>`, at an address on the runner inside the computer. The runner writes
each MCP request to its standard output, and the worker sends it to the gateway's
`/mcp` endpoint as that person, through the same gateway client the built-in agent
uses, and writes the reply to the runner's standard input. The credential stays on
the worker. The gateway decides which MCP servers and tools the person gets.

The runner tells each CLI about the server through that CLI's own option: the Claude
Agent SDK's `mcp_servers`, Codex's `mcp_servers` configuration and OpenCode's `mcp`
configuration. Claude Code keeps MCP tools behind its own tool search and loads one
when the model looks it up.

- MCP tool calls run without Moyai's approval step, like the CLI's own shell.
- A connection set to read-only, or limited to named tools, is not offered to a CLI,
  because the worker forwards MCP calls without inspecting them.
- A reply is passed back whole once the gateway has finished it, and the gateway
  client allows 30 seconds for it.
- Only gateway connections are offered. Connections Moyai holds itself, such as a
  GitHub or Slack sign-in, are not.

## What the chat shows

Text, tool calls and tool results appear live and in the saved work timeline. Text
arrives as the model writes it. Stop ends the turn at once; the worker then closes
the runner's input, and the runner interrupts the CLI with that CLI's own interrupt,
which also ends a shell command it was running. The worker learns of Stop with its next
activity heartbeat, which it sends every 2 seconds, so the CLI and its command end 2 to 3
seconds after the chat shows the turn as stopped. The next message continues the same
conversation, which records that the turn was interrupted. A runner waits for the previous
turn's CLI to exit before it starts its own, for up to 30 seconds if that CLI was left
behind by a worker that was lost.

## Cost

Responses and Chat Completions streams carry their cost. The gateway's Messages
stream does not, so Claude Code's requests are priced by the existing gateway
receipt recovery (`LITELLM_SPEND_RECOVERY_ENABLED`, on by default) about a minute
after they finish. See [inference cost capture](inference-cost-capture.md).

## Image

`native/src/moyai/tools/coding_clis.py` adds a small Python environment for the
runner with the Claude Agent SDK and the Codex SDK at pinned versions. Each SDK
brings the Claude Code or Codex build it was released with, so raising a pin raises
the SDK and its CLI together. OpenCode comes from the locked `tools/package.json`.
Its plugin package is installed at build time because OpenCode otherwise installs it
during a chat's first turn and stalls that turn for about a minute.

## Limits

- Private repository checkout and the connections Moyai holds itself are not
  available to the CLI yet.
- A CLI's tool calls run without an approval step, and Claude Code's plan mode is off.
  Codex asks its questions as text.
- OpenCode is told that every model reads images, because it otherwise replaces each
  image with a note. A text-only model given an image answers with its provider's error.
- A turn is not retried. If the worker restarts mid-turn, the turn fails.
- A command Claude Code runs in the background ends with the turn.
- A chat whose computer was made before the CLIs called the broker themselves keeps the
  earlier runner, which asks the worker for its model calls. Its turns fail with the
  ordinary failed-turn message, and the worker's log says to start a new chat. A new
  chat works.
