# Vision

Models are powerful. This project is a thin layer that lets you run coding agents in the cloud.

We let the model and its harness do the heavy lifting. We add only what they cannot do for themselves: an isolated sandbox, credentials and permissions, and recovery when something dies.

When in doubt, do less. Prefer a tool the agent can call over a workflow we have to maintain.

The core is small and stays small. `@moyai/core` runs an agent and `@moyai/durable` makes it safe. Everything else, including our own features, is a plugin on the same public API you use.

It is built to be built on. Pick a harness or bring your own, add hooks before and after every turn and tool call, and put your own UI in named slots. The API is versioned, and we do not break it without a deprecation window.

This is where we are heading, not all of it is in the code yet. [ARCHITECTURE.md](ARCHITECTURE.md) has the design and what has landed.
