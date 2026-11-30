# Work across bots

The Bots inventory links to **All bot work**. This view lists current web chats
and managed child sessions across the bots the viewer can use. It offers search
by bot/session name, Created by me and Shared with me filters, and the same
All work, Needs input, Active and Inactive filters as an individual bot.

Opening a row uses its exact existing conversation. Reading the list grants no
additional right to answer questions, approve actions or control another
person's request. Those controls retain their existing authorization.

The view, filters, search and pagination cursor live in the hash route. Browser
Back returns to the same filtered page. The query is ordered by creation time
and identity, so updates to a session do not move it across pagination
boundaries. Newest sessions recovers from an unavailable cursor.

`bot_work` shares the status and current-coordinator predicates with individual
bot work. One bounded query selects session metadata; it does not fetch every
bot's conversation, hydrate model checkpoints or add a task queue.
Authorization runs in an explicit transaction against the current individual
and Can use membership. Configure/share permission alone does not reveal work.
The cursor is checked against the same current authority as the rows.

Archived/deleting/deleted bots, deleted sessions, previous coordinators and
Slack audiences are excluded. Slack thread access remains source-specific.
Confirmed access loss clears the displayed rows, and obsolete requests cannot
restore them.

This is a cross-bot session list. It does not implement a Canvas layout, PR
review/report inbox, snooze/dismiss, or new steering/approval authority.
