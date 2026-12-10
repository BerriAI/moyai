# Human task assignees

A bot ticket can record one responsible person, independently of its session
claim. Creating, changing or clearing the assignee does not start or stop work,
grant access, notify the person, or wake a promise. Existing status changes keep
their existing promise behavior.

Use `assignee: {"user_id": "..."}` or
`assignee: {"username": "person@example.test"}` in task creation or an edit.
The username is resolved as an exact sign-in email (where LiteLLM Gateway signs
everyone in, as the person's gateway user ID) through the canonical
identity adapter, which rejects missing, disabled and nonindividual accounts. A creator can assign
themselves. An assignee need not already have board access; assignment grants
none. The board response declares whether its locator is an email, a gateway user ID or a username.

On edit, omit `assignee` to preserve it, or send `assignee: null` to clear it.
Edits use the existing task version, request key, encrypted audit and bot/actor
transaction fences. A later account removal does not erase historical
responsibility; an unavailable product profile displays as “Former member”.
Deleting a bot erases its assignment rows with the rest of its board content.

Task listing accepts `assigned_to=<canonical-user-id>`, `assigned_to=me`, or
`unassigned=true`. The two filter forms cannot be combined. `me` refers to the
current human requester. Filters only narrow the caller's existing board and
child-claim scope; unknown IDs return an empty result without a directory lookup.
Children cannot change human responsibility.

The SDK tools use the same service as the typed HTTP routes. Existing Temporal
histories keep their old tool schemas and durable listing operation behind the
`moyai-bot-task-assignees-v1` patch. Filtered listing has its own durable operation.
Old results deserialize with an absent assignee default. The original mutation
operation strips the new default to retain historical fingerprints. A distinct
durable operation records explicit assignment intent, including null, because
Pydantic's durable serialization fills defaults and cannot preserve fields-set.

Schema v58 adds one indexed association table with task and user foreign keys.
Both the offline registry and frozen online expansion are registered. No existing
table or historical expansion is rewritten.

This implements documented reference-bot behavior. Reference-bot assignment
notifications and required board membership were not independently established.
The current interface supports HTTP and bot chat; graphical assignment controls
and browser qualification remain outstanding.
