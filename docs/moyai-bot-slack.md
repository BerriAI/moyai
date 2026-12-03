# Per-bot Slack apps

The [canonical bot architecture contract](moyai-bots-design.md) defines shared
knowledge, authority, audience, failure and release semantics.

Each bot has its own encrypted Slack app configuration, browser-bound OAuth
consent, SDK installation and token rotation, selected channels, signed webhook
verification, attributed admission, source-bound controls and durable replies.
The settings page uses shared Radix/shadcn controls and generated API contracts.
The default sender policy is **People with access**. An explicit
[Organization members policy](bot-slack-sender-policy.md) admits verified
organization individuals without granting web access. Workspace-only and
external Slack audiences remain separate parity work.

The admission adapter uses the existing `SlackHost` normalization and native
turn runtime. New bots use a [shared coordinator](bot-shared-coordinator.md)
and bot-owned memory across admitted sources. Historical bots retain their
separate audience memory and thread conversations; no automatic migration
combines their context.
Canonical identity checks require a fresh eligible Slack profile, an exact
link to an existing individual and current individual authorization. Connection grants remain web-only unless
their giver explicitly allows Slack use.

The reply adapter reuses `Delivery`, `DeliverySchedule`, `Event`, AgentChat
rendering and the Slack SDK. It checks original source authority before posting;
uncertain sends can only be reconciled by reading exact bot/message metadata.
Signed uninstall and token revocation remove local installation authority.

Personal-access review cards link to the exact authenticated Moyai request,
without granting web chat access or exposing the giver's catalog in Slack.
URL-button clicks still require Slack acknowledgment. The app manifest enables
Interactivity at the same per-bot webhook, and setup instructions cover existing
apps. After SDK signature verification, Moyai checks the app and workspace and
uses the shared navigation-action allowlist. A click creates no work or consent;
the signed-in web requester completes the existing review. Unknown actions
cannot enter a tool approval path through this endpoint.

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
A first DM, mention or subscribed thread reply can register a Slack source using
the app's verified `users.info` response. The canonical email matcher can link it
to an existing individual sign-in. This creates no individual account, browser
session or bot membership. Unknown people remain unable to start work; known
people still require **Can use** under the default policy. Organization access
uses its separately configured sender policy. Ineligible profiles, unaddressed channel
messages and disconnected installations cannot register a new source. A lookup
cannot overwrite a source created concurrently or recreate one removed while
that lookup was in flight.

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

The dispatcher uses the existing coordinator ownership lifetime
and the standalone/local-rehearsal lifespan. Its input,
profile and delivery loops retain retry schedules across restarts and drain
in-flight sends before returning ownership. Profile maintenance follows the
original admitted source through child work and deferred resumes. A temporary
profile outage delays publication without discarding the answer. Rate-limit
responses retain Slack's retry timing through the existing coordinator policy.
The source index is rebuilt from sealed authority for pre-v42 turns; it does
not itself grant authority.

Unsupported commands fail explicitly rather than becoming ordinary model tasks.
Bot inbox entries use `bot_pending`;
ordinary Slack pumps also exclude bot-marked deliveries.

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
   For shared-context bots, a configuring human must also acknowledge that
   replies, status and approval requests may reveal shared knowledge to current
   and future channel readers. This is separate from sender and web permissions.
   Existing selections need explicit review; historical list-only audit entries
   do not constitute acceptance. Removing and re-adding a channel cannot revive
   earlier queued messages. Shared and Slack Connect channels remain unsupported.
4. **Share access.** The default sender policy is “People with access.”
   Reuse the bot's independent use permission and verified Slack/Moyai
   identity links. A first addressed message can establish the link by matching
   a fresh eligible Slack profile to an existing individual sign-in.
   The optional organization policy uses its own versioned admitted authority.
   Neither policy implies web-history permission. Workspace-only and external
   senders remain unsupported.

A public HTTPS callback is an installation prerequisite. Local application
testing can use the already authorized authenticated test tunnel. Installing an
app in a real workspace is a separate external action; do not install one merely
to make a local fixture look like live Slack proof.

## Modules and persistence

`BotSlackDestinations` owns the common destination-acceptance check using the
existing configuration audit. Signed envelopes, admitted source authority and
all bot-owned reply/outbound deliveries freeze the original acceptance revision.
Admission and dispatch compare it with the current installation generation and
selected channels. A new acceptance cannot authorize old missing or stale
receipts. Every channel send checks current provider membership/exposure; the
same rules cover multipart continuations, child approvals and control replies.
Settings expose selected and accepted channels separately so legacy destinations
can be reviewed or removed.

Channel setup uses short authorization transactions around provider I/O and a
final configuration compare-and-swap. Posts commit dispatch ownership before
network I/O, then retain confirmed receipts independently of later revocation.
This does not change the existing credential adapter's serialized token
rotation; its refresh transaction remains a separate release-review item.

`BotSlackInstallations` owns application configuration, one-use OAuth state,
encrypted SDK installation records, token rotation, and disconnection. It uses
Slack SDK installation and token-rotation types instead of another token format
or refresh algorithm. It does not grant account tools to the bot.

Additive tables hold bot app configuration, pending OAuth state, thread
ownership and admitted Slack input provenance. Any future schema change must
register both the native migration and its frozen online expansion.

The transport's routing key includes installation ID, Slack app ID, workspace
ID, channel ID, and thread timestamp. The current `SlackThread` table has
uniqueness on only team/channel/thread and `SlackApp` is limited to dev/dot.
Neither can safely represent two bot apps in the same thread as it stands.
A bot-owned thread table preserves the existing dev/dot invariants.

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

The access-only policy resolves the sender through a verified link to an existing
individual. Registering a provider source never substitutes for that individual
or its bot permissions. Record both the transport identity and the admitted
person. Recheck the original link, sender authority, bot use permission,
installation generation, channel policy, payer, and resource grants during
execution and publication. Changing a link cannot transfer an admitted turn to
another person.

Historical isolated bots retain a conversation and audience namespace for each
Slack thread. New shared bots retain original source authority while using one
coordinator and memory store. Allowed senders can ask about that shared context.
Child sessions inherit the parent's exact audience and grants. Account access
and reply destinations remain source-specific under either conversation policy.

Do not relax `Database.allowed_session` or ordinary `Bots.require` for Slack-only
senders. The organization policy uses typed source authority through admission,
execution, delegation and publication; it does not relax web authorization.

## Delivery and lifecycle

Responses use the exact installation from the admitted source and stay in the
source thread. Reuse existing message formatting, delivery receipts, and
uncertain-send rules. Slack SDK retries are disabled for writes whose
acknowledgement may be lost. A timed-out send is reconciled against provider
metadata; absence from one thread page does not authorize posting again.

[Explicit outbound messages](bot-slack-messages.md) use the same ledger and SDK
for human-authorized DMs or selected-channel posts from the bot's own app.
Their frozen recipient receipts are separate from automatic source-thread
replies. Web and scheduled results are not automatically broadcast.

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
