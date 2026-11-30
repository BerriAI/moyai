# Per-bot Slack apps

Implementation in progress, November 30, 2026. Builds on the bot execution
layer in PR #771.

The local branch has encrypted app configuration, browser-bound OAuth consent,
SDK installation/token rotation, channel-selection APIs, signed webhook
verification, attributed admission, source-bound controls and a durable reply
adapter. The API contracts are generated. No real Slack workspace has been
connected. Version 41 adds installation-owned threads and explicit Slack consent
on account grants; execution protocol 18 retains signed Slack source authority.
Version 42 adds input retry schedules and a queryable turn-source index for
profile refresh and fair reply staging. Main owns v36, so the bot expansions
follow it at v37–v42. The complete PostgreSQL migration suites passed
110 checks with one skip.
Released historical expansion definitions remain unchanged.
The settings page uses the shared Radix/shadcn controls and generated client for
app credentials, OAuth, channel selection, event instructions and disconnection.
Browser checks cover failure recovery, secret clearing, stale revisions, permission
loss, pagination, focus and 1440/768/320px layouts in both themes.

The new admission adapter uses the existing `SlackHost` normalization and native
turn runtime. Each channel/DM has separate bot memory; each thread has a distinct
conversation. Web bot sharing cannot reveal those conversations or their children.
Canonical identity checks require a fresh eligible Slack profile, an exact existing
link and current individual authorization. Connection grants remain web-only unless
their giver explicitly allows Slack use.

The reply adapter reuses `Delivery`, `DeliverySchedule`, `Event`, AgentChat
rendering and the Slack SDK. It checks original source authority before posting;
uncertain sends can only be reconciled by reading exact bot/message metadata.
Signed uninstall and token revocation remove local installation authority.

Questions, per-action approvals/rejections, status and Stop use the existing
native deferred-result and stop machinery. Answers name the exact waiting task;
approvals name its exact pending call. Only the original sender in the original
thread can control it. Command receipts deduplicate provider retries and retain
the original authority through resume without granting web-history access.

The per-bot SDK profile adapter reuses the canonical profile eligibility,
email-conflict and account-linking policy under the existing writer gate.
Refreshing a healthy profile preserves running authority; changed or ineligible
profiles fence it. Provider outages do not overwrite the last verified observation.
Installation generation is rechecked after network reads.

Attachments reuse the existing verified Slack downloader, inspection cache,
encrypted object storage, image previews and native attachment-copy tool. The
bot's own SDK token reads file metadata; every read and final capture rechecks
the signed source and sender. Audio originals are retained without invoking the
legacy unmetered transcription path.

Managed children return questions and approval requests to the original Slack
thread. Targeted replies resume only that child under the original requester's
authority. Stopping the root suppresses unsent child questions and prevents
child resume. Invalid command notices use the existing delivery ledger and only
an already-authorized task in the same thread; they create no model turn.
`stop` and `status` address the thread's root task. An exact task ID targets a
managed child or an earlier task for status. Targeted Stop requires the named
task to remain active, and neither form can cancel a session with another
pending request: the native Stop operation would also cancel that queued work.
An old ID cannot stop a resumed task, sibling or newer sender's request.
Child status and Stop acknowledgements remain publishable after the root stops,
with the same source, requester and revocation checks. Status reports only the
task state; stopped-root child questions and deferred replies remain fenced.
Receipts deduplicate concurrent retries and uncertain acknowledgements reconcile
without sending again. These targeted controls are a deliberate Moyai behavior;
Devin's equivalent per-bot behavior has not been observed.
Publication projects the signed sender through the canonical identity adapter
before checking session access, so a valid command acknowledgement retains fresh
product authorization without borrowing a browser sign-in.

The dispatcher is now wired into the existing coordinator ownership lifetime
and the standalone/local-rehearsal lifespan in this local branch. Its input,
profile and delivery loops retain retry schedules across restarts and drain
in-flight sends before returning ownership. Profile maintenance follows the
original admitted source through child work and deferred resumes. A temporary
profile outage delays publication without discarding the answer. Rate-limit
responses retain Slack's retry timing through the existing coordinator policy.
The source index is rebuilt from sealed authority for pre-v42 turns; it does
not itself grant authority.

Unsupported commands fail explicitly rather than becoming ordinary model tasks.
Bot inbox entries use `bot_pending`;
ordinary Slack pumps also exclude bot-marked deliveries. This remains local work
in progress, not an available Slack bot experience or a feature-parity claim.
There is no separate Slack PR or live installation proof yet. The authorized
vault was checked: no dedicated Slack app credentials were found in the relevant
Slack/Moyai searches. A real, authorized test installation is still required.

## Supported installation

Each Moyai bot needs its own Slack application and bot user. Changing a message's
display name cannot produce an independent mention handle, installation, or
permission boundary.

Devin's one-time authorization and automatic child-app installation are a useful
product reference. Slack's `managed_apps:install` documentation explicitly
reserves the scope for partners; developers cannot request it. Do not expose a
nonfunctional “Authorize” action or silently borrow the existing Moyai/Dot token.
Use the standard app-manifest and OAuth installation flow until Slack grants
Moyai access to managed apps.

The four steps remain:

1. **Create the bot's app.** The creator opens a prefilled Slack manifest and
   provides that application's client ID, client secret, and signing secret
   through an authenticated form. Enable the app's event subscriptions after
   saving the credentials, when Moyai can verify the signed URL challenge.
   This is a clearly labelled fallback, not
   Devin's automatic managed-app authorization. Credentials are sealed by the
   existing host security module and never returned in a settings response.
2. **Add to Slack.** Use Slack SDK `AuthorizeUrlGenerator` and
   `AsyncWebClient.oauth_v2_access`. Bind one-use OAuth state to the creator,
   current sign-in, app configuration revision, and a short expiry. Preserve
   native Strict-cookie handling through a first-party callback landing page.
   Validate the actual app, team, bot user, token type, and required scopes before
   marking the installation connected. An admin approval delay stays in Slack's
   normal installation flow.
3. **Select channels.** List channels with the installed bot's token. Joining a
   selected public channel is an explicit configuration action. Private channels
   require `/invite`. A successful API response or verified membership establishes
   readiness; merely saving selected channel IDs does not.
4. **Share access.** The first supported sender policy is “People with access.”
   Reuse the bot's independent use permission and existing verified Slack/Moyai
   identity links. Broader organization/workspace/external sender policies need
   their own admitted authority and must not imply web-history permission.

A public HTTPS callback is an installation prerequisite. Local application
testing can use the already authorized authenticated test tunnel. Installing an
app in a real workspace is a separate external action; do not install one merely
to make a local fixture look like live Slack proof.

## Modules and persistence

`BotSlackInstallations` owns application configuration, one-use OAuth state,
encrypted SDK installation records, token rotation, and disconnection. It uses
Slack SDK installation and token-rotation types instead of another token format
or refresh algorithm. It does not grant account tools to the bot.

Use additive tables for bot app configuration, pending OAuth state, thread
ownership, and admitted Slack input provenance. Register the next native schema
version and its frozen online expansion; preserve v36–v39 identities.

The transport's routing key includes installation ID, Slack app ID, workspace
ID, channel ID, and thread timestamp. The current `SlackThread` table has
uniqueness on only team/channel/thread and `SlackApp` is limited to dev/dot.
Neither can safely represent two bot apps in the same thread as it stands.
Prefer a bot-owned thread table over weakening the existing dev/dot invariants.

Reuse the existing durable `SlackInbox`, `Delivery`, and delivery scheduling
records with an explicit installation discriminator. Existing dev/dot pumps
must exclude bot-owned records before any bot ingress is enabled. Unknown or
removed installations fail closed; no dispatcher falls back to the dev token.

The bot transport must use Slack SDK `SignatureVerifier`, checking the original
body and signature timestamp. The path's installation is only a lookup hint:
the verified envelope must match its app and workspace. Persist the sealed
event before acknowledging it. Reject bot messages and unsupported edits
without starting model work. Deduplicate the provider message, not just its
envelope: one message can arrive as both `message` and `app_mention`.

## Admission and audiences

Keep the existing `BotExecution` and `TurnAdmission`. A Slack adapter supplies
verified provenance, never a creator-authored substitute message.

The initial access-only policy resolves the sender through an existing verified
individual identity link. Record both the transport identity and the admitted
person. Recheck the original link, sender authority, bot use permission,
installation generation, channel policy, payer, and resource grants during
execution and publication. Changing a link cannot transfer an admitted turn to
another person.

Each Slack thread receives a bot-owned conversation and an audience namespace
that includes its installation and channel. The bot's web coordinator remains
separate. Child sessions inherit the parent's exact audience and grants.
Private web memory or another channel's memory cannot become Slack context.
Adding a Slack message to a global web chat and then posting its unrestricted
answer to the source channel would violate this rule.

Do not relax `Database.allowed_session` or ordinary `Bots.require` for Slack-only
senders. Broader sender policies require a typed source-authority path through
admission, execution, delegation, and publication. They remain unavailable until
that whole path is implemented and verified.

## Delivery and lifecycle

Responses use the exact installation from the admitted source and stay in the
source thread. Reuse existing message formatting, delivery receipts, and
uncertain-send rules. Slack SDK retries are disabled for writes whose
acknowledgement may be lost. A timed-out send is reconciled against provider
metadata; absence from one thread page does not authorize posting again.

Pause blocks new work. Revoked use, changed linkage, disconnected installation,
changed source policy, and bot archive suppress known-unsent deliveries and
fence further tool use. An ambiguous already-sent message remains an unresolved
receipt until reconciliation establishes its result. Reinstallation rotates
installation generation so old events and deliveries cannot use its new token.

Disconnect and deleting the Slack app are distinct operations. Revoke credentials
through Slack's supported APIs when requested, retain an audit receipt, and
never describe local token removal as successful remote app deletion.

## Verification

Supplementary contract tests must cover wrong app/team/signature, replayed
OAuth state, different browser or creator, stale config, duplicate event
envelopes, two apps in the same thread, revoked membership/linkage, disconnected
installation, token rotation, ambiguous delivery, and channel-memory isolation.
Use the actual SDK behind controlled HTTP responses for these tests.

Actual-app proof must deploy the baseline and final revisions locally, install
an authorized test app, and exercise real DM, mention, thread follow-up, and
denial behavior with the real gateway. Record what Slack accepted and what Moyai
admitted. If a workspace installation or identity-link prerequisite is missing,
state it precisely; fixtures and signed synthetic requests do not establish
end-to-end Slack authorization or delivery.

Sources:

- https://docs.slack.dev/reference/scopes/managed_apps.install/
- https://docs.slack.dev/reference/methods/apps.managed.permissions.set/
- https://docs.slack.dev/app-manifests/configuring-apps-with-app-manifests/
- https://docs.slack.dev/reference/methods/apps.manifest.create/
- https://docs.slack.dev/tools/python-slack-sdk/oauth/
- https://docs.devin.ai/work-with-devin/bots/slack
