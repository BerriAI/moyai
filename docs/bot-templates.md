# Built-in bot templates

Bots → Templates provides QA Engineer, Migration Engineer and Data Analyst roles.
Opening a template only displays its complete instructions. Use template opens
the same editable creation form as Create bot. Cancel does not create a bot.

Creation uses the existing generated `createBot` client and `BotCreate` contract.
The catalog derives its editable fields from that generated type. Only name,
description, avatar and instructions initialize the form; no template object or
extra field is sent. Retries preserve the creation request key.

The normal backend creates a private bot owned by the current individual.
Connections, secrets, memberships, memory, conversations and schedules are not
copied. The bot owns its instruction copy; later catalog edits do not alter it.
Templates grant no new execution authority and install no automatic triggers.

The catalog is reviewed application content, not user data. It needs no new API,
schema, persistence service or dependency. The library and preview use the
existing bot layout; the editor uses shared shadcn/Radix controls and the existing
mutation lifecycle, including stale-response protection after navigation.

This adds built-in template creation toward Devin parity. Organization template
sharing, model-generated template drafts, adding prompts to existing bots and
signed public links remain separate work. Prompt editing before creation is a
Moyai usability choice; Devin's public documentation does not settle that detail.

Verification includes browser cases for preview, edits, cancellation, retries,
unknown links, navigation during creation and responsive layouts. Those cases use
synthetic APIs. Before/after evidence must separately run the actual application;
if model behavior is demonstrated, use the real configured gateway.
