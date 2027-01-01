# Terminal app

`moyai` is Moyai in a terminal. It is a client for your existing deployment: you type in the terminal, and the session still runs in its cloud sandbox, shows up in the web UI and Slack, and keeps going if you close the terminal. Open as many terminals as you like, one session in each.

It is not published yet. Run it from a checkout.

## Run it from source

With Node.js 22 or later, from the repository root:

```sh
npm run cli
```

To put `moyai` on your `PATH`:

```sh
cd packages/cli
npm ci
npm run build
npm link
```

The first run asks for your Moyai address and opens your browser to sign in. Set `MOYAI_URL` to skip the question. `http://` works only for `localhost`.

## Use it

| Command | What it does |
| --- | --- |
| `moyai` | Open the interactive terminal |
| `moyai "fix the flaky retry test"` | Open it with a first message |
| `moyai -c` | Continue your most recent session |
| `moyai -r <session>` | Continue a session by ID |
| `moyai -p "summarize the open PRs"` | Send one message, print the reply and exit |
| `git diff \| moyai -p "review this"` | The same, with the prompt piped in |
| `moyai sessions` | List your sessions |
| `moyai login [address]` | Sign in, or switch servers |
| `moyai logout` | Forget this computer's sign-in |

`--model <id>` picks the model for the messages you send and `--harness <id>` the harness for a new session. With `-p`, the reply goes to stdout and `--verbose` adds tool activity on stderr. The exit code is 1 when the turn fails.

It opens on a panel with your account, the server and your most recent sessions, and shows the session's title under the input and on the terminal tab, so several panes are easy to tell apart. The title follows the session as the agent or another surface renames it.

Inside the terminal:

| Key or command | Action |
| --- | --- |
| Enter | Send. A message sent while a turn is running steers it, as in the web UI. To queue it until the turn finishes, choose **Queue** under **Settings → Session preferences**. In the web UI, Cmd+Enter or Ctrl+Enter still sends it now |
| `\` then Enter, or Ctrl+J | New line |
| Esc | Interrupt the running turn |
| Up, Down | Earlier messages |
| `/` | List the commands. Up and Down choose one, Tab completes it, Enter runs it |
| `/new` | Start a new session |
| `/resume` | Pick one of your sessions. Type to filter the list |
| `/rename` | Give this session a title |
| `/model` | Choose the model for your next messages. Type to filter the list, or name one: `/model <id>` |
| `/harness` | Choose the harness. Before the first message it sets the new session's harness. After the current turn finishes, switching keeps the same session and sandbox when compatible. Otherwise the CLI follows a linked session |
| `/open` | Open the session in the browser |
| `/browser` | Open Moyai in the browser |
| `/status` | Show the server, account and session |
| Ctrl+C twice, Ctrl+D or `/exit` | Quit. The session keeps running |

When a session asks to use a tool, the terminal asks you to allow it once, allow it always, or refuse.

Colors follow Moyai's theme. Set `NO_COLOR` to turn them off.

## How sign-in works

The terminal signs in the same way as the [desktop app](desktop.md#how-sign-in-works): your browser approves the request and passes its Moyai session, encrypted to a one-time key, to the terminal on a loopback address. The browser page names the desktop app. Deployments behind Cloudflare Access work the same way, with the same binding cookie limit.

The sign-in is saved in `~/.config/moyai/cli.json` (or `$XDG_CONFIG_HOME/moyai`, or `$MOYAI_CONFIG_DIR`), readable only by you. It shares the browser's session, so signing out of an SSO session in the browser ends it too.

The browser must run on the same computer as the terminal. `MOYAI_NO_BROWSER=1` prints the sign-in link without opening it.
