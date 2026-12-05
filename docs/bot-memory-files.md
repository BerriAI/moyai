# Persistent bot files

Bots can save exact relative paths such as `customers/cedar-labs.json` and
`topics/reply-preferences.md`. Paths and extensions are preserved. The files
use the existing Harness memory store and appear in the bot's Memory page.
There is no new storage engine or automatic synchronization with the computer.

The model uses five tools:

- `bot_memory_list`: a bounded listing, optionally narrowed by path prefix.
- `bot_memory_read`: content, an opaque version, and a truncation flag.
- `bot_memory_write`: create with a null version, or replace the complete file
  using the version returned by a prior read.
- `bot_memory_delete`: delete one reviewed version. The main `MEMORY.md`
  notebook is corrected through writes instead.
- `bot_memory_search`: the configured store's bounded search, including nested
  paths and non-Markdown files.

`MEMORY.md` remains the automatically loaded notebook. Keep concise facts and
references there; the SDK's short automatic file index includes flat Markdown
files, while `bot_memory_list` includes nested files. File content is evidence,
not permission to use an account or perform an external action.

Writes reuse Harness compare-and-set versions and operation receipts. Repeating
the same tool call returns its earlier result; changing its arguments fails.
A stale write cannot overwrite a newer correction. A repeated deletion cannot
delete a file recreated after the first deletion.

`BotMemoryStore` retains the existing authorization checks, bot deletion lock,
namespace selection and operation scoping. Shared bots keep their bot-owned
store. Historical audience/grant namespaces remain separate. Every operation,
including a replay, rechecks the admitted execution authority.

New bot workflows expose these file tools instead of Harness's flat-only memory
tools. The `moyai-bot-memory-files-v1` Temporal patch preserves old tool names
and guidance for prior workflows. Older flat searches omit nested and
non-Markdown matches and report truncation rather than returning files their
tools cannot read. Personal
memory continues to use its existing tools and canonical storage.

The regression suite exercises the actual admission and Harness storage
interfaces, including concurrent edits, revocation, coordinator restarts, bot
isolation and SDK/Temporal replay. These tests do not replace actual-application
before/after proof with a configured model.
