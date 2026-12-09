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

Teams needs Microsoft sign-in (`ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`,
`ENTRA_CLIENT_SECRET`) and a public HTTPS `MOYAI_PUBLIC_URL`. The bot's creator
then opens **Microsoft Teams** in the bot's settings and:

1. Creates a single-tenant Azure Bot in the same Microsoft tenant, sets its
   messaging endpoint to the address shown, and turns on the Teams channel.
2. Saves the application (client) ID and a client secret. Moyai stores the
   secret encrypted and never shows it again.
3. Downloads the Teams app package and uploads it in Teams, then adds it to
   each team or chat where people should be able to @mention it.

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
