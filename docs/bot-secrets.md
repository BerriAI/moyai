# Bot-owned keys

Members with Can configure can add, replace and remove keys in a bot's Secrets
settings. A key is available to authorized bot work, including managed children
and admitted Slack and scheduled requests. Values cannot be revealed through the
settings API. Restarting chat preserves them.

## Existing credential path

Values remain in the canonical `provider_secrets` vault, encrypted with its
existing security module. The new `bot` scope uses the reserved `bot:<bot-id>`
owner namespace. The existing scope column is text; no new credential store or
schema expansion is needed. Ordinary sessions and legacy credential readers
reject this scope. Personal and organization credential controls cannot edit it.

The bot uses the existing `credentials_list`, `credentials_request` and
`credentials_run` tools. Listing returns metadata; requesting available access
creates an attributable, session-bound handle. The broker checks the current
sender, bot, source, payer, lifecycle and resource authority before decrypting.
Replacement or removal invalidates old handles. The existing command-effect
receipt and pre-dispatch check also reject revoked or superseded work.

Only the trusted command activity materializes values. The existing command
runner injects them into that command and bounds/redacts its output; values are
not supplied as model tool arguments or saved in bot configuration/audit details.
Redaction is the existing runner's exact/raw, URL-encoded and base64 replacement,
not a guarantee against a deliberately transformed value or an external effect.
Commands already dispatched can finish after replacement or removal.

Configuration serializes with the canonical credential writer and bot revision.
Creation retries retain their original identity and cannot resurrect a deleted
or replaced value. Replacement/removal require both the reviewed bot revision
and secret revision. The encrypted bot audit and canonical credential audit
retain the actual editor, not a synthetic bot user.

## Scope

This page manages persistent generic environment keys, one value per key. It
does not create provider inference keys, AWS SSO profiles or credential files.
Existing organization credentials keep their normal policies and lifetimes.
Personal credentials are never acquired implicitly, even by a private bot.
Personal-secret grants and chat-driven creation/approval remain separate work.
When a bot needs an unconfigured key, the request is refused without creating a
personal credential form or asking for the value in chat.

The product broker is required. Standalone settings show that requirement and
do not offer a save operation. Native protocol 23 fences mixed-role execution.
Live Slack transport must be verified separately from credential authorization.
