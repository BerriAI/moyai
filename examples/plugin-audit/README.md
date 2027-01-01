# Sample plugin: audit log and a bash policy

A [Moyai plugin](../../docs/plugins.md) that uses only the public plugin API:

- `moyai.before("tool", fn)` blocks a risky bash command before it runs. Before hooks fail closed, so throwing is the block.
- `moyai.after("turn", fn)` appends one JSON row per turn to an audit file. After hooks fail open, so a failed write never fails a turn.

The folder is laid out like a plugin repository: `moyai-plugin.yaml`, the entry `index.mjs`, and nothing imported from the rest of this repo. To use it, copy the folder into a repository of your own, allow that source with `MOYAI_PLUGIN_SOURCES`, and install it as an admin.

## What works today

The server does not hand plugins `moyai.before` and `moyai.after` yet, and it does not run tool hooks yet ([#2130](https://github.com/BerriAI/moyai/issues/2130)). Until it does, setup throws, and the server reports the plugin as skipped. It does that on purpose: a policy plugin that loaded without its rules would look like a server that enforces them.

The tests run the plugin against the hook runner from `@moyai/core`, which is the runner the server's turn loop uses.

## The audit row

Rows go to the file named by `MOYAI_AUDIT_LOG`, or `moyai-audit.jsonl` in the server's working directory. A row holds the time, session, run, user, source and how the turn ended. It leaves out the prompt and the reply, since they can hold secrets.

## The bash policy

`bash-policy.mjs` is a short list of patterns: recursive delete of `/` or `~`, piping a download into a shell, force-push, writing to a disk device, and a fork bomb. It shows how to write a rule. It is not a security boundary.

## Checks

```sh
npm test    # from this folder, after `npm ci --include=dev` and `npx tsc -b packages/core` at the repo root
```

`test/public-api.test.mjs` fails if the plugin imports anything but Node built-ins and its own files.
