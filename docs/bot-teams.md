# A bot's own Microsoft Teams app

A bot can have its own Microsoft Teams app. People message it in a personal
Teams chat, or @mention it in a group chat or channel, and get the same answer
they would get in the bot's web chat.

## What a person can do

- Send the bot a text message in a personal chat. The bot's final answer comes
  back in that chat.
- @mention the bot in a group chat or channel. The answer comes back there, in
  the thread of the message, and everyone in that chat or channel can read it.
  A message that does not mention the bot is ignored.
- Answer the bot's question by replying with text in the same chat or thread.
  A request that needs a form or an approval links to the bot in Moyai.

Answers are sent as Markdown, so tables, lists and code blocks display as they
do in web chat. Files, cards and streamed progress are not supported yet.

## Setup

Teams needs a public HTTPS `MOYAI_PUBLIC_URL`. Where LiteLLM Gateway signs
everyone in (`MOYAI_GATEWAY_LOGIN=true` without Cloudflare Access sign-in) it
needs nothing else: people sign in with the gateway from the bot's link. Any
other way of signing in also needs Microsoft sign-in (`ENTRA_TENANT_ID`,
`ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET`).
The bot's creator then opens **Microsoft Teams** in the bot's settings and:

1. Creates a single-tenant Azure Bot, sets its messaging endpoint to the address
   shown, and turns on the Teams channel. Where the deployment sets
   `ENTRA_TENANT_ID`, every bot is created in that tenant.
2. Saves the application (client) ID and a client secret and, where the
   deployment sets no `ENTRA_TENANT_ID`, the directory (tenant) ID Azure shows
   beside them: a single-tenant bot cannot reply without it. Moyai stores the
   secret encrypted and never shows it again.
3. Downloads the Teams app package and uploads it in Teams, then adds it to
   each team or chat where people should be able to @mention it.

An installation that signs everyone in with LiteLLM Gateway and set the three
`ENTRA_*` values for Teams can remove them. A bot connected on this release
keeps its tenant. One connected on an earlier release saved none: its creator
saves its application again, with the tenant ID.

## Who the bot answers

Microsoft signs every request. AgentChat's Teams adapter checks that signature,
the tenant and the app, and that Microsoft's Bot Connector sent the request,
before Moyai saves anything. A token another application in the tenant obtained
for the bot is refused.

Moyai then matches the sender's Microsoft directory ID to the Moyai account
that signs in with that Microsoft account, or that has linked it in Settings.
The message enters the bot through the same admission as a web chat message
from that person, so the bot's sharing, state, budget and account grants all
apply unchanged. A sender with no matching account is told how to link one and
no work starts. This holds in a group chat or channel too: being a member there
does not let a person use the bot.

With `MOYAI_GATEWAY_LOGIN=true` the sender is matched to a LiteLLM Gateway
account instead. The first time someone messages a bot in a personal chat, it
replies with a link to sign in with the gateway. The page behind the link names
their Teams account by its Microsoft directory ID, not by a display name; the
link has to be opened within ten minutes and works once. From then on their Teams messages, to any bot and in any chat, are
messages from that gateway account, until they sign out of Moyai or the gateway
ends their sign-in. In a group chat or channel the bot does not post the link,
because everyone there would see it: it asks the sender to message it in a
personal chat first. A message sent before signing in waits. The bot answers it
once its sender has signed in from the link, without their sending it again, if
that is within ten minutes of sending it; after that the message is dropped.
Whoever signs in from a link becomes that Teams account here, so never sign in
from a link someone else sent you.

Who pays for a Teams message is the workspace billing setting, as for a message
to the bot on the web: the bot's creator until an administrator chooses, then
the sender or the creator. Either way the creator pays for someone else's
message only while Moyai holds a gateway sign-in of the creator's that the
gateway has not refused. While the gateway refuses it, the sender pays.

Because a Teams message is a web chat message from that person, the bot can use
the accounts given to it in Teams as it can in web chat, and it posts the answer
where it was asked. This differs from the bot's Slack app, where each giver
allows Slack use separately and the creator selects the channels.

## Delivery

Each message is saved before Teams gets its acknowledgement, and the turn is
started in the same transaction that marks the message admitted. A message
that Teams delivers twice starts one turn. A message that cannot be admitted,
for example during a database outage, is retried for an hour and then dropped.

A reply is sent at most once. Moyai records that it is about to send before
calling Microsoft. It sends again only when Microsoft answers 412, 429, 502 or
504, or when the request never reached Microsoft. A reply whose outcome is
unknown is not repeated. Long answers are split into several messages at line
breaks.

Before each send, Moyai checks again that the bot is still active and that its
access and the person's have not changed. If they have, the reply is not sent.

Disconnecting Teams, or saving the application's credentials again, ends the
Teams work in progress: a message that has not started does not start, and an
answer that has not been sent is not sent. Work that already started still
finishes and stays in the bot's web chat.

Saved Teams messages are removed after 30 days, and at once when the bot is
deleted. Disconnecting erases the stored client secret. It does not remove the
app from Teams or delete the Azure Bot.
