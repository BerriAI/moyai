# Slack message access

The [canonical bot architecture contract](moyai-bots-design.md) defines shared
knowledge, authority, audience, failure and release semantics.

Each bot has an independent **Who can message** setting. The default remains
**People with access**: a verified linked individual must also have Can use on
the bot. Existing installations and historical task receipts keep this default.

**Organization members** allows verified individuals in this Moyai organization
to interact in Slack without direct bot sharing. This requires product identity,
organization Slack direct messages, and identity linking to be enabled.
Standalone mappings do not establish organization membership.

Changing the setting requires Can configure, the current bot revision, and an
explicit shared-context acknowledgment when selecting organization access.
Allowed Slack senders can ask about the bot's shared conversation, working files
and saved knowledge. Review that context before broadening access.

Slack access creates no BotMembership, sign-in, or personal account grant.
Bot discovery, web conversations, history, memory, settings and connection
management still use their existing web permissions. Accounts and connected
bots must separately permit Slack use. Only the original sender and thread can
answer questions, approve actions, check status or stop their task.

The policy admits DMs and messages in the bot's selected channels. It does not
admit workspace users without a verified organization sign-in, external Slack
Connect channels, or unselected channels. These broader policies are separate
features.

## Admission and revocation

`BotSlackPolicies` owns the policy and its version. Signed ingress first verifies
the installation and canonical Slack-to-individual relationship, then admits the
sender under the saved policy. The version is frozen in `BotSlackSource` and
retained through child work and approval continuations.

Native admission reuses the existing pending source-receipt path. Runtime access
uses the bound task's complete authority; fresh web reads keep the membership
check. Identity, policy, lifecycle, billing and account grants are rechecked
before execution and publication. Changing the policy advances bot authority,
so old work is revoked even if the same policy is selected again later.

Schema v54 adds `moyai_bot_slack_policies` through both migration registries,
without changing or backfilling existing bot tables. Missing rows and historical
receipts resolve to People with access, version zero.

The regression suites cover admission without web access, both conversation
policies, configure-only edits, acknowledgment, stale concurrent writes,
organization gates, identity revocation, deferred controls, managed children
and delivery suppression. Fixture suites supplement actual local application
and isolated live Slack before/after proof; they do not establish provider
workflow parity.
