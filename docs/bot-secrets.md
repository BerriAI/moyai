# Bot keys and personal access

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
Fresh shared-bot inputs enable the personal-access and bot-owned change flows
below through `moyai-bot-clarifications-v1`. Old histories, deferred decisions
and restored checkpoints retain their originating mode, including `False`.
An unconfigured key outside the eligible typed flow is refused without asking
for its value in chat.

The product broker is required. Standalone settings show that requirement and
do not offer a save operation. Current native protocol 28 requires coordinated
retirement of incompatible API, worker, broker and coordinator owners; see
[activation and compatibility](moyai-bots-design.md#activation-and-compatibility).
Live Slack transport must be verified separately from credential authorization.

## Personal access requests and grants

`BotSecretGrants` references an eligible persistent generic personal key in the
canonical vault. Giving one's own secret does not require Can configure;
configurers cannot give another person's secret. Can share and the giver can
revoke a grant. A giver retains that ability after losing bot membership.
Only Can share sees the complete grant inventory; givers can list their own.
Typed routes and the generated client expose a requester-only Personal access
page, a Can-share inventory under What it can access, and giver revocation.
The global page remains usable after bot membership loss. It is available only
where the canonical product broker is configured.

Input admission captures grant IDs and revisions. New grants do not expand an
existing run, child, resume or promise wake. The broker revalidates the captured
grant, giver and canonical key before materialization. Secret values stay in the
existing vault and are never selected by the grant module.

Routine value rotation follows the same key. Existing execution handles fail on
revision mismatch; a new credential request must obtain the rotated revision.
Changing the key's owner, identity, format, scope or lifetime requires regrant.
Revocation, expiry and giver removal deny use. Slack use requires a separately
recorded audience acknowledgment.

The activated `bot_secret_request_access` SDK output records intent and ends its
step. A shared bot asks its original individual requester to select their own
exact key/revision and acknowledge the audience. A creator-private bot can
select one unambiguous matching creator key automatically after the host proves
the effective incoming human audience. A shared peer or Slack channel prevents
that automatic path; a truncated catalog cannot establish uniqueness.

Both paths wait for accepted source completion and settled work, then commit the
grant and a fresh attributed input together. Original human/budget lineage and
Slack provenance are preserved. Stop, Recycle, expiry and authority changes
prevent later application. Deleting the bot cancels pending requests and revokes
the references without deleting the giver's personal keys.

Pending Slack requests add a host-authored review card to the existing source
reply, through the same delivery identity, authority checks and uncertain-send
reconciliation. Only the first part of a long reply carries the card. It links
to one exact request on the Personal access page and contains no secret name,
value or personal catalog. Ready private requests, declined requests and expired
requests do not add a consent card.

The link is navigation, not a bearer grant or approval. Its destination requires
the original requester's current sign-in, including for people allowed to use
the bot in Slack without web bot membership. It reuses the existing requester
review API and consent dialog; opening the link makes no write. Other users
receive no request metadata. Invalid links do not fall back to a personal catalog,
and route or identity changes clear the prior decision state. Resolved links
show the current outcome without offering the old action.

## Bot-owned changes from chat

The activated `bot_secret_change` output proposes adding, replacing or removing a
bot-owned key and finishes its coordinator step. A Can-use requester can propose;
a current Can-configure member reviews the action and audience. Add/replace use
a password field on the authenticated secure form, never a value in the model
tool arguments or Slack. A private creator bot can remove its own key
automatically after the host rechecks its effective audience and settled work.

Review appears in Secrets settings, in coordinator chat for configurers, and
on an exact-request page linked from the existing Slack result. It is separate
from personal giver consent. Both domains share request bounds, source checks,
the Event routing projection and configuration dispatcher. They retain
different permission checks and Event-kind filters. The API client and payload
types are generated from Pydantic, and forms use the shared secret field and
dialog controls.

Saving commits the canonical key mutation, editor audit and decision outcome
together. The dispatcher never receives or writes the value. It later queues a
fresh input using the original requester, Slack route and budget lineage.
Stop/Recycle cancels unsubmitted coordinator requests. A key change that already
committed remains saved even when the old task cannot continue. Independent
children retain their existing Recycle behavior. New key use still goes through
the existing revision-bound credential handles.

The same dispatcher also visits [account consent/removal](bot-account-consent.md)
using explicit Event-kind filters on the existing routing index. Account
consent calls `BotResources`; personal-secret access calls `BotSecretGrants`;
bot-owned changes call `BotSecrets`. Sharing source validation and dispatch does
not merge their giver/configurer permissions or move credentials into model
context. There is no new approval engine, ledger or vault.

The final live proof on runtime `6ca6fa03` passed for detached shared questions,
account consent with a real Cloudflare MCP call, UI account revocation after
membership loss, and legacy approval continuation across role replacement.
Those account checks do not qualify personal-secret value handling or bot-owned
secret changes. Live Slack activation, actual GitHub creation and analytics
proof, and production cutover/rollback remain unqualified. Controlled tests
remain supplementary; full parity is not certified.
The [audit](bots-architecture-audit.md#activation-and-evidence-status) records the
runtime pin and artifacts. The detailed contract lives in
[the bot architecture](moyai-bots-design.md#personal-secrets-use-the-existing-credential-broker).
