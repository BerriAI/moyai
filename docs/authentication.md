# Sign-in and user roles

Moyai uses its canonical identity directory, signing secret, cookie and role
records. It cannot bootstrap a replacement native admin.
Historical private ownership, personal credentials and Slack identity links keep
their original account IDs. Native projections are created only after canonical
authentication succeeds.

## Usernames and passwords

In Helm and Docker installations, sign in with the workspace password (leave the
username blank) to get started. An administrator can then give each person their
own username and password under **Settings > Users > Add user**, and later rename
them, reset the password, change their role or disable them. Resetting a password
or disabling someone ends all of their sessions and stops their running work.
Passwords are hashed. These accounts are individual accounts, like those from an
identity provider. `PASSWORD_LOGIN_ENABLED=false` turns off both the workspace
password and these accounts; they are also unavailable while Cloudflare Access
sign-in or LiteLLM Gateway sign-in is on.

Accounts without a verified email (these, LiteLLM Gateway and Microsoft sign-ins)
keep their roles in a table added by schema revision 24. An installation that has
not applied that offline migration cannot add them yet.

## Login via LiteLLM Gateway

`MOYAI_GATEWAY_LOGIN=true` makes **Login via LiteLLM Gateway** the only way to sign
in. Google, Okta and Microsoft sign-in, the workspace password and username accounts
are not offered while it is on, and sessions they started end. A
person signs in on the gateway at `LITELLM_API_BASE`, picks a team, and returns as a
Moyai member shown under the name the gateway holds for them: their user alias, else
their email, else their user ID. An older gateway states only the ID. The gateway does
not verify the alias or the email, so Moyai uses them as a display name only. To share a
bot with one of these people or assign them a task, enter their gateway user ID, which the
gateway does verify. The forms ask for it by that name, and a bot's member and request
lists and a chat's sharing list show it under each name. An account another sign-in made
has no such ID, so those lists show none under it and the ID under one person never leads
to someone else. Their
model calls then run as that user and team, so the gateway's own model access, budgets
and rate limits apply to them. Work that runs for anyone else keeps using
`LITELLM_API_KEY`.

Slack uses the same sign-in. When someone who has not signed in from Slack mentions the
bot or sends it a direct message, the bot does not answer yet. It shows them, where
nobody else sees it, a link to sign in with the gateway. The page behind the link names
their Slack account by its member ID, and shows nothing a sender chooses, such as a
display name. The link has to be opened within ten minutes and works once. The
first message they sent waits for it: once they sign in from the link, Moyai answers
that message without their sending it again. It is dropped instead if they have not
done so ten minutes after sending it, or if they delete or rewrite it first. A message
that reaches Moyai more than ten minutes after it was sent is not shown a link. After
they sign in, Moyai answers that Slack account as their gateway account: it can use
their memory and connected accounts, and its model calls run under a gateway sign-in.
Whose sign-in follows the workspace billing setting, as it does for a shared chat on the
web: the sender's own, or that of whoever started the thread. Whoever started a thread
or a shared chat pays for another person's message, and in a shared chat lends them
tools, only while Moyai holds a gateway sign-in of theirs that the gateway has not
refused. Once they have signed out, or the gateway has refused a renewal as no longer
valid (`invalid_grant`, for example because the account was deactivated or left its
team, or the sign-in was revoked or ran out), each new message is its sender's. That
lasts until the gateway renews the sign-in at a request of their own, or they sign in
again. Moyai learns of a refusal when the sign-in next comes up for renewal, so a
message already accepted with them as payer still fails, as does an approval or answer
that continues it. Nothing a Slack sender does runs on `LITELLM_API_KEY`.

The link between a Slack account and a gateway account lasts until that person signs out
of Moyai; the bot then shows a new link. It shows one too while the gateway refuses
their sign-in, and answers again if the gateway renews it. Whoever signs in from a link
becomes that Slack account here, so never sign in from a link someone else sent you;
signing out of Moyai undoes it. While this sign-in is on, Moyai does not read a sender's
Slack profile: no sender is looked up, refused or matched to an account by email, and
`SLACK_IDENTITY_LINKING_ENABLED` has no effect. A sender Moyai has not seen before is
shown by their Slack ID, and a bot installed in Slack as its own app does not recognise
senders or message people directly.

The Slack account a person signed in from is their Slack account in Moyai. A message the
bot sends "to me" from a web chat goes there, the link from a web chat to their Slack
direct messages opens there, and on the web they can open the bot's chats in that
workspace's public channels and in the private channels that account is in. Usage
reports count its messages as theirs. Someone with no Slack account signed in, or with
two in one workspace, is told to message the bot in Slack and sign in from its link.
Moyai does not read whether a Slack account is a guest: a guest who signs in with a
gateway account can open the bot's chats in every public channel on the web.

A bot's Microsoft Teams app uses the same link. In a personal chat the bot replies with
it; in a group chat or channel, where everyone reads the reply, it asks the sender to
message it in a personal chat first. Messages sent before signing in wait and are
answered once the sender has signed in from the link, if that is within ten minutes
of sending them. After they sign in, a message from that Teams
account is a message from their gateway account in every chat with any bot here, and
who pays follows the workspace billing setting as for a message to the bot on the web:
the sender, unless an administrator chose the creator. As in a thread or a shared chat,
the bot's creator then pays for someone else's message only while the gateway has not
refused the creator's own sign-in. Signing in to Moyai with Microsoft plays no part. See
[bot-teams.md](bot-teams.md).

Their model list follows the gateway too. The picker offers the models LiteLLM lets
that user and team call. Moyai keeps the list with their sign-in, asks the gateway
again after five minutes, and keeps offering the last list while the gateway cannot
answer. Wherever
work runs as them (chats, Slack, automations, goals, swarms, responsibilities and
the bots they own) Moyai accepts the model they name and LiteLLM decides each call.
Anyone else keeps the models Moyai ships with. A message someone else sends to a bot
is that sender's work unless an administrator chose the creator to pay, so the sender's
own LiteLLM permissions and budget decide the call to the bot's model.

Their role follows the gateway: at every sign-in a gateway proxy admin becomes a
Moyai administrator and anyone else a member, so a role edited in Moyai lasts until
that person next signs in. A gateway from before it reported roles leaves the role
to Moyai, where an administrator sets it. With no other way to sign in, the first
administrator has to be a gateway proxy admin, so use a gateway that reports roles.
While the gateway cannot be reached, nobody can sign in.

Turning this on for an installation that signed people in another way is a fresh start:
each person gets a new account for their gateway user. The accounts the earlier sign-in
made are kept but are no longer accounts here. Nobody can sign in to them, the work
scheduled under them stops, and they are not listed under **Settings > Users** or
offered when sharing a chat. A Slack or Microsoft Teams sender is answered again once they
sign in from the bot's link, as their new account: what they did from Slack through their
earlier account (personal memory, GitHub sign-in) does not come back. Turning it off
again brings the accounts back; an automation that came due in between stays paused
until its owner turns it on again.

In Helm and Docker installations the person is an individual account, listed
under **Settings > Users**.
The account belongs to that gateway, and a deployment has one gateway. Point
`LITELLM_API_BASE` at a different one and everyone signs in again, as that gateway's
user: once the deployment has started and reached the new gateway, the earlier gateway's
accounts stop working, like accounts from an earlier way of signing in. Point it back and
each person has their account again once they sign in. Set the variable for every role. It is unavailable while
Cloudflare Access sign-in is on.

Set it up once:

1. Set `PUBLIC_URL` to this deployment's HTTPS URL. The callback is
   `PUBLIC_URL/auth/litellm/callback`.
2. On the gateway, a proxy admin sets the `moyai_url` UI setting to the same URL
   (or connects Moyai from the gateway dashboard). The gateway refuses the sign-in
   until this is done.
3. To remove gateway discovery and client registration from the sign-in request,
   run this command from the Moyai environment with the installation's URLs.

   ```sh
   python -m moyai.gateway_registration --gateway "$LITELLM_API_BASE" --moyai "$PUBLIC_URL"
   ```

   Set `MOYAI_GATEWAY_LOGIN_REGISTRATION` to the emitted JSON for the installation.
   It identifies the public OAuth client and its exact callback URL. Generate it
   again when changing either URL, the gateway's public issuer, or the key the
   gateway uses to seal client registrations. Installations that omit this setting
   register in the background at API startup and reuse the result for five minutes.
   After expiry the next sign-in refreshes it. Each login gets a fresh state and
   PKCE challenge, and the gateway checks consent on every flow.

When **the same Gateway and user directory** move to a new HTTPS address, set
`MOYAI_GATEWAY_ORIGIN_MOVE` on every role at the same time as the URL change.
For example, an installation with a private API endpoint might use
`{"previous_public_url":"https://app-old.example","public_url":"https://app.example","previous_issuer":"https://old.example","issuer":"https://login.example","gateway":"https://api.example"}`.
Pin the original and new Moyai URLs in `previous_public_url` and `public_url`.
Use the original account issuer for `previous_issuer`, the new discovery issuer for
`issuer`, and `LITELLM_API_BASE` without `/v1` for `gateway`. Keep this setting
for the lifetime of the account mapping. Configuring it grants the new issuer
authority over existing accounts with matching Gateway user IDs. Confirm that
those IDs still belong to the same people before enabling it. Update the connected
Moyai URL and client registration as above. Each person signs in again for a new
grant and retains their existing account, private chats and linked chat identities.

The gateway issues a credential that expires in ten minutes, is limited to its
inference routes and is bound to a key generated here (DPoP, RFC 9449). Moyai
stores the credential, its rotating refresh token and the key encrypted, renews
the credential before each model call that needs it, and signs every model
request. A credential that cannot be renewed fails the request; it never falls
back to `LITELLM_API_KEY`. Signing out ends all of that person's sessions and
revokes the gateway grant. A bot they created is stopped for everyone while they
are signed out, and takes new messages again by itself once they have signed in
again. That does not bring back the accounts they gave the bot or its schedules:
remove those accounts and give them again, and turn the schedules back on.

It does not change MCP or skills, which still use a personal LiteLLM Gateway
connection.

## Google and Cloudflare

Keep existing Google OIDC settings and `PUBLIC_URL/auth/google/callback` registered
at the provider. Google verifies issuer, audience, signature, expiry, nonce,
verified email and allowed hosted domain. `GOOGLE_ADMIN_EMAILS` supplies defaults
for identities without an explicit saved role; stored role assignments win.
Use the canonical Users page for role changes, which checks optimistic revisions,
last-admin protection and the current actor within the write transaction.

If Cloudflare Access is enabled, retain its existing audience, team and identity
policy. With `CLOUDFLARE_ACCESS_LOGIN=true`, Moyai verifies the employee assertion
on each request and maps it to the canonical identity. A plain forwarded-email
header or machine token cannot establish an employee session. See
[the edge boundary](cloudflare-access.md).

## Direct Okta sign-in

Deployments can also authenticate directly with Okta, including
when the UI uses `CLOUDFLARE_ACCESS_UI_MODE=private-network`. This does not change
Cloudflare routes or policies. Create an **OIDC Web Application** in Okta with the
Authorization Code grant and client-secret authentication (`client_secret_basic`).
Enable PKCE and assign only the intended users or groups. Register the exact
`PUBLIC_URL/auth/okta/callback` redirect URI, including any deployment base path.
Moyai requests only `openid email profile`; it does not need Okta API scopes,
refresh tokens, a browser client secret, or the implicit grant.

Set these values in the deployment's existing runtime secret:

```text
OKTA_ISSUER=https://your-company.okta.com
OKTA_CLIENT_ID=<web application client ID>
OKTA_CLIENT_SECRET=<web application client secret>
OKTA_ALLOWED_DOMAINS=example.com
OKTA_ADMIN_EMAILS=admin@example.com
```

The org issuer is sufficient for sign-in; a configured custom authorization
server issuer (`https://your-company.okta.com/oauth2/<server-id>`) also works.
Use the exact issuer without a trailing slash. The server must reach that
issuer's HTTPS discovery, token, JWKS and userinfo endpoints. All discovered
endpoints must use the issuer's origin. Tokens are signature/issuer/audience/
expiry/nonce checked, and userinfo must match the verified subject and contain a
verified email in the allowed domains. State is single-use, browser-bound and
bound to the Okta issuer/client; token exchange also uses PKCE.

The Google and Okta adapters use one OIDC flow for state, PKCE, token validation,
account resolution and session creation. Provider-specific settings select the
issuer, client credentials, endpoints and verified email claims.

Both buttons can open **the same Moyai account**. After signing in with an existing
Google or Okta account, open **Settings → Sign-in** and choose **Link Google** or
**Link Okta**. The existing sign-in must be at most five minutes old; sign out and
sign in again if prompted. Complete the other provider's sign-in using the same
verified work email in the same browser. Linking requires the original Moyai
session throughout the callback, a single-use browser-bound state, and the second
provider's verified identity. Shared passwords cannot link personal accounts.

A provider's issuer and subject are pinned to the existing account ID. Roles,
private conversations, personal credentials, memory, and usage remain on that ID;
no ownership rows or saved roles are rewritten. Subsequent sign-ins through either
provider resolve through the same account service. Saved email roles still win
over configured admin defaults. Linking changes the account's authority version,
so already-admitted work may require fresh authorization.

A matching email alone never links accounts. A first login that matches another
account asks the user to sign in through their existing method and link it. Changed
emails/subjects, different verified emails, ambiguous accounts, or providers that
already belong to another account require administrator review. Existing duplicate
accounts are not merged or deleted by this flow. No unlink or administrative merge
API is introduced. Legacy provider-specific IDs remain valid; they are not renamed.

The canonical source schema advances to revision 23 for pinned OIDC identities
and link intent on login states. Use the reviewed offline migration/upgrade flow
before starting this release; there is no new online migration path. Native
application tables and existing ownership references are unchanged. Cloudflare
Access mappings and its external app/policy configuration are untouched.

Logout ends the Moyai session, not the organization-wide provider session. Provider
unassignment does not immediately revoke an existing Moyai cookie; the existing
12-hour maximum session lifetime and local account/role checks still apply.

Keep password login enabled until a real Okta administrator login and access to
the required workspace data have been verified. This configuration does not
disable the password automatically.

After confirming a real administrator login, an operator may disable shared
password login with `PASSWORD_LOGIN_ENABLED=false`. Preserve `SESSION_SECRET`,
`ENCRYPTION_KEY` and existing data; do not rotate them as part of consolidation.
Shared passwords do not identify an individual for personal data access.

Authorization is checked at admission and again at model/tool boundaries.
Approval does not override revoked permissions. Personal memory and credentials
remain private to their owner even when a viewer is an administrator. UI tests
use synthetic accounts; validate the actual identity provider during deployment.

## Sign in with Microsoft Entra ID

Moyai uses the canonical product directory. Upgrade the installation with the offline schema migration for revision 24 before enabling Microsoft sign-in.

1. In Microsoft Entra **App registrations**, register a **Web** application for **Accounts in this organizational directory only**. Register the exact public Moyai URL followed by `/auth/entra/callback`. For example, a deployment at `https://moyai.example.test/team` uses `https://moyai.example.test/team/auth/entra/callback`.
2. Copy the directory tenant ID and application client ID. Create a client secret for the Web application. For Helm, put `ENTRA_TENANT_ID` and `ENTRA_CLIENT_ID` in chart `config` and `ENTRA_CLIENT_SECRET` in the existing `runtimeSecret`. For split Docker, supply the same variables through the installer's existing configuration and secret settings. Keep the secret value in the deployment secret store. Rotate it before its Microsoft expiry.
3. In **Enterprise applications**, open this app and enable **Assignment required?** under **Properties** if access should be limited to assigned employees. Assign the test employees under **Users and groups**. Moyai requests the OIDC identity scopes `openid profile email`. Microsoft Graph application permissions are unnecessary.
4. Open Moyai in a separate browser and choose **Sign in with Microsoft**. The account starts as a member. For a new Entra-only installation, keep a workspace administrator password enabled for setup. Sign in with that password (or use an existing provider administrator), then open **Settings → Users** and promote the Microsoft account. Verify access to Settings with a fresh Microsoft login before disabling the bootstrap password.

Moyai binds the tenant and Microsoft directory object ID to the account. Changing a name or email preserves the account, role, and private chats. Microsoft accounts can sign in without an email claim. Select a Microsoft teammate by display name and confirm their tenant-qualified account ID. A Microsoft profile email cannot establish a Slack identity match or grant access to a personal credential. If the address matches an existing Google or Okta identity, sign in using that method and explicitly link Microsoft in **Settings → Sign-in**. The original recent session must remain open while completing the second sign-in. Direct provider buttons are available when Cloudflare Access login and LiteLLM Gateway sign-in are turned off.

Sign out to end this browser's Moyai session. Local account disable takes effect on protected requests. Removing an enterprise app assignment takes effect at Microsoft on a fresh login. An existing Moyai cookie can last up to 12 hours. Test both fresh sign-in and the existing browser session when offboarding.
