# Chats that run on Codex, Claude Code or OpenCode

A chat can run on a coding CLI instead of Moyai's built-in agent. On the new-chat
page the Agent select next to the model starts on the built-in agent and lets the
person pick Codex, Claude Code or OpenCode. The pick stays when they change the
model.

The choice is saved on the session (`moyai_sessions.harness`) and does not change
afterwards, so a later message sent with another model stays on the same CLI.
Sessions created without `harness`, such as those from Slack or the API, run the
built-in agent. An automation can choose a CLI for the chats it starts (see
[Automations](#automations)). `GET /api/me` lists the available CLIs in `harnesses`.
The list is empty unless computers run on Modal. With an empty list no Agent select
is shown, and creating a CLI session returns 422.

## How a turn runs

The CLI runs inside the chat's computer, so its shell, file edits, planning and
conversation history are the CLI's own. Its MCP servers are the person's LiteLLM
gateway connection and Moyai's own automation tools (see [MCP servers](#mcp-servers)),
and the CLI's own `git` and `gh` reach the repositories of the workspace's GitHub and
GitLab connections (see [Repositories](#repositories)).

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
(`MAX_AGENT_ITERATIONS`; there is none by default). The same key reaches the chat's
repositories within the limits under [Repositories](#repositories); those requests
are not counted.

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
must be a public one. On the way to `/broker/native/v1/`, `/broker/native/git/` and
`/broker/native/github/`:

- nothing may ask for a sign-in the computer does not have, such as a Cloudflare Access
  service token;
- a request body as large as a model request must pass, and the answer must not be
  buffered. A `git push` is one request as large as what it sends: the bundled nginx
  allows 21 MB (`client_max_body_size`), and a larger push fails;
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
- Only gateway connections are offered as MCP servers. The workspace's GitHub and
  GitLab connections reach the CLI through `git` instead (see
  [Repositories](#repositories)); its Slack connection does not reach the CLI.

### Moyai's automation tools

The CLI also gets one MCP server named `moyai`, on the same relay. It carries the
automation tools the built-in agent has (`automation_list`, `automation_create`,
`automation_pause` and the rest), with the same names and descriptions, so a person
can ask a CLI chat to schedule something and the result is on the Automations page.
The worker answers these requests itself (`native/src/moyai/harness_mcp.py`), as the
turn's requester, with the checks the tools make for the built-in agent. They are not
forwarded to a gateway, and the computer gets no credential for them.

- A change is recorded with the same receipt as the built-in agent's tool call. While
  one has an unknown outcome, further automation changes in that turn are refused. It is
  closed by the time the chat's next turn starts.
- As for the built-in agent, the tools answer only a person signed in as themselves,
  through whichever sign-in the deployment uses. The shared workspace password is not
  enough.
- `automation_webhook_setup` is not offered. It takes a credential request, which only
  the built-in agent can make.
- A message the person sends mid-turn does not hold a call back until the CLI has taken
  it, as with the CLI's other tools.
- The server is left out where the workspace has automations switched off, and in a
  bot's chat.
- A CLI on a computer started before this server existed knows it as `litellm_moyai`.
- The tool definitions add about 17 KB to each model request Codex makes and about
  28 KB to each one OpenCode makes. Claude Code loads a tool when the model looks it up.

## Repositories

A chat that has the workspace's GitHub or GitLab connection selected can use the CLI's
own `git`, and for GitHub `gh`, on the repositories that connection covers, at their
ordinary address (`https://github.com/<owner>/<repository>`). The CLI can clone, push a
branch and open the pull request (`gh pr create`). No token enters the computer.

1. The worker tells the runner which hosts the chat has a repository connection or the
   person's own sign-in for: `https://github.com`, and the address of the GitLab.
2. The runner passes git's and gh's requests for those hosts on to the broker, with the
   turn's key. Before it starts the CLI it writes settings that only this turn's CLI
   and the commands it runs read, through `GIT_CONFIG_SYSTEM` and `GH_CONFIG_DIR` in
   the CLI's environment. The computer's own `~/.gitconfig` and any `gh` sign-in are
   not changed, and the key is in none of these settings.
   - git uses `http://<host>/` for the host, with the runner as its proxy
     (`url.http://<host>/.insteadOf`, `http.http://<host>/.proxy`), so it hands the
     runner its request on the loopback address. A checkout still names its host,
     which is how gh knows the repository.
   - gh sends its requests to a socket the runner listens on (`http_unix_socket`),
     with a placeholder token so that it sends them.
3. The broker (`native/src/moyai/product_git_routes.py`) checks the key the way a
   model request's is checked, so it stops working when the turn ends. It adds a token
   of the connection selected for the chat and sends the request on to the host:
   - `/broker/native/git/<provider>/<repository>/...`, for git, with a GitHub App
     installation token for that repository only, or the GitLab token;
   - `/broker/native/github/...`, for gh, with a GitHub App installation token for code
     and pull requests in the chat's GitHub repositories.

### The person's own GitHub or GitLab sign-in

A private chat that has the person's own GitHub or GitLab sign-in selected (**Settings →
Connections → Your apps**, see [Personal app connections](personal-app-connections.md))
uses that sign-in for that host instead of the workspace's connection. `git` and `gh` then
act as that person.

- git reaches any repository on github.com with the person's token, and gh reaches
  GitHub's API with it. GitHub decides what the person may do.
- The broker adds no limit of its own: no branch rule, and no refusal of a review or a
  merge. Pushes and pull requests are the person's own. The built-in agent is stricter
  with the same sign-in: it has no merge, review or delete tool, and asks for approval
  before a change.
- What the sign-in was granted is the boundary. A GitHub App sign-in is held to the
  App's installed repositories and permissions. A classic OAuth App sign-in asks for
  `repo` and `read:org`.
- Where the workspace has made GitHub read-only, the sign-in reads and changes nothing.
- When the sign-in cannot be used (it expired, or the workspace turned GitHub off), git
  and gh show the reason, such as "Reconnect it in Settings", and reach nothing on
  github.com until it is fixed or the connection is taken off the chat.
- It is used in a chat the person is in and in a run of their own automation, with "Use
  proactively" on or off: that switch is Dot's. Flipping it changes nothing for the
  person's chats: a run they asked for goes on, and the chat keeps its computer, its
  history and its memory. Only work that runs by itself and is in flight at that moment
  (an automation run, a sub-agent, Dot) stops, and its next run starts as usual.
- The token is added by the broker for each request and does not enter the computer.

A GitLab sign-in works the same way for git, with these differences:

- git reaches any project on the GitLab the sign-in was made on (`GITLAB_OAUTH_BASE_URL`,
  `https://gitlab.com` unless the deployment names another), on any branch and with any
  push option. `git push -o merge_request.create` opens the merge request as the person.
- In a CLI chat only git uses it. There is no `glab` and no GitLab API route in the
  computer.
- With both a GitLab sign-in and the workspace's GitLab connection selected, git uses the
  sign-in, and reaches only the GitLab it was made on.
- The built-in agent uses the same sign-in through GitLab's own hosted tools, where a
  change needs the person's approval and there is no tool to merge, approve a review or
  delete a pipeline.

What follows from how the requests are passed on is the same as for a workspace
connection: git can only clone, fetch and push (no Git LFS), only an address that starts
with `https://github.com/` or the GitLab's address is sent this way, only while a turn
runs, and gh gets back an answer's body but does not follow a redirect to a download.

With a workspace connection the broker adds no limit of its own either: no branch rule, no
list of push options, and no refusal of a review or a merge. It only keeps a GitLab
connection to its own setting for merge requests, as described below. The credential is the
workspace's, shared by everyone who can select the connection, in web chats, Slack
threads, bots and automations. What it may do is decided by the host: the repositories the
admin selected, what the GitHub App or the GitLab token was granted, and the host's own
branch protection. A team that needs `main` kept from a chat protects it on the host.

What git may do:

- Only clone, fetch and push (`info/refs`, `git-upload-pack`, `git-receive-pack`).
  Git LFS is not passed on.
- A push goes to the host as git sent it: any branch, a tag, a force-push, a delete,
  and any push option. `git push -o merge_request.create` opens a GitLab merge request,
  and options such as merging when the pipeline succeeds or skipping CI are passed on
  too. The host accepts or refuses each ref, and GitLab decides which project an
  option may target.
- A GitLab connection that lets the chat push and not open merge requests
  (`open_merge_request`) cannot open or change one with a push option either. GitLab
  acts on a `merge_request.` or `mr.` option as part of the push, so the broker reads
  the start of that connection's pushes, its ref updates and options, and refuses one
  that carries such an option. git shows why for each ref. Other options are passed
  on. A push whose ref updates and options exceed 1 MiB, some 8,000 refs, is
  refused on such a connection, and git shows only an HTTP 400 for it.
- A read-only connection can clone and fetch and cannot push.
- GitHub's token is for the one repository. GitLab's reaches every project of the
  connection, so the broker first has GitLab confirm that the path is still the
  selected project.
- GitHub refuses a push that changes `.github/workflows`, because the token has no
  permission for workflows.
- A repository that no selected connection covers is sent on with no credential. A
  public repository therefore still clones, and for a private one git shows that no
  connection selected for the chat allows it.
- While a chat has a connection for a host, all of the CLI's git requests to that host
  go through the runner and the broker, public repositories included, and
  `git remote -v` shows `http://<host>/...`. A program that does not read git's proxy
  setting (some libgit2-based tools) asks the host itself and gets no credential.
- Only an address that starts with exactly `https://<host>/` is sent this way. An ssh
  address (`git@github.com:...`), one with a user name in it or one that spells the
  host in capitals goes to the host itself with no credential.
- git reaches those hosts only while a turn is running, because the runner is what
  passes its requests on. A git credential helper the person set up in the computer is
  not asked for those hosts.

What gh may do:

- Its requests reach GitHub's API with a token for code and pull requests in the chat's
  GitHub repositories, the same two permissions git's token has. It can open, change,
  comment on, review, merge and close a pull request. The pull request, the review and
  the merge are made by the GitHub App, as the built-in agent's pull requests are.
- The code permission is GitHub's, and it is wider than a merge: it also lets the CLI
  write files, branches and tags and create a release through the API.
- A review from the App can count towards a required approval, so anyone who can use
  the connection can have it approve a pull request, their own included. GitHub's
  branch protection is what limits that.
- A change needs a connection that is not read-only and that lets the chat open pull
  requests; a read-only one reads them. The token changes code only where every
  repository it covers also lets the chat push.
- GitHub refuses what the token has no permission for, such as `gh pr checks`, issues
  and workflow runs.
- Each request gets a token of its own from GitHub, made when the request arrives.

A push, a pull request, a review and a merge run without Moyai's approval step, like the
CLI's own shell. Unlike the built-in agent, the CLI can push to any branch the host
allows, merge, and change or close a pull request it did not open, and its pushes and
pull requests are not in Moyai's publication record.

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

## Automations

An automation that starts a new chat for each run can run on a coding CLI. The
automation editor shows an Agent field next to the model, saved as `cli` in the
automation's definition. Each run's chat is then created on that CLI, and the run is a
CLI turn like any other. The automation service keeps the schedule, the event triggers,
the hourly limit and the run history. Nothing is scheduled inside the CLI.

- An automation that continues an existing chat has no Agent field. Its runs use the
  agent that chat was created with.
- Bot schedules and attention checks always run the built-in agent, and a definition
  that gives them a CLI is refused.
- Saving a definition with a CLI returns 422 unless computers run on Modal.
- Changing the CLI is an edit like any other, so the automation must be enabled again.
- A run reaches the automation tools through the `moyai` MCP server. As with the
  built-in agent, a run a schedule started can read and change only its own automation,
  and only what the owner allowed under self-management.
- An automation created from a CLI chat runs on that chat's CLI. By default it
  continues the chat. One that starts a new chat for each run gets the chat's CLI as
  its `cli`, unless the request names another CLI. An edit made in any chat keeps the
  saved `cli` unless it names another. To give the automation the built-in agent,
  change the Agent field on the Automations page.
- Accounts chosen for an automation reach a CLI run as they reach any CLI chat: a
  GitHub or GitLab connection through `git` (see [Repositories](#repositories)), and
  the others Moyai holds itself, such as Slack, not at all.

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
during a chat's first turn and stalls that turn for about a minute. `gh` is one of the
computer image's system packages, next to `git`.

## Limits

- The CLI is not told which repositories the chat's connections cover; the person
  names the repository. Moyai's own review and CI tools, and its Slack connection, are
  not available to the CLI.
- A CLI cannot ask the person a question or for an approval. Its ask-the-user tool is
  off and its tool calls run without one.
- OpenCode is told that every model reads images, because it otherwise replaces each
  image with a note. A text-only model given an image answers with its provider's error.
- A turn is not retried. If the worker restarts mid-turn, the turn fails.
- A command Claude Code runs in the background ends with the turn.
- A chat whose computer was made before the CLIs called the broker themselves keeps the
  earlier runner, which asks the worker for its model calls. Its turns fail with the
  ordinary failed-turn message, and the worker's log says to start a new chat. A new
  chat works. A computer made before `gh` was added to the image has neither `gh` nor a
  runner that reaches the chat's repositories; a new chat has both.
- `gh` works for the chat's GitHub repositories only. Inside the CLI it does not see a
  `gh` sign-in the person made in the computer, and what needs another host, such as
  `gh auth login`, fails.
