# Product automations

`product_automations.py` owns authorized definition changes, occurrence
admission, routes and the registered Temporal declarations.
`product_automation_sync.py` reconciles saved intent with confirmed schedules.
The access, events and tools modules consume those interfaces. The model files
own their existing persistence records.

Import individual modules. The initializer does not register workflows,
instantiate services or perform I/O. Workflow and activity names, schedule
identities, task queues, receipts, lock ordering and caller-owned transactions
remain unchanged. The canonical `app.automation_*` definitions and historical
data remain in `app`.

`product_schema.application_metadata` registers models using their package
locations while retaining every migration identity and frozen expansion.
Existing `test_product_automation*`, automation continuity, private automation,
schema and Temporal suites exercise the interfaces.

## Bot schedules

`bot_automations.py` resolves bot ownership and admits calendar occurrences
through `BotExecution`. `Definition.bot_id` is immutable. A bot schedule cannot
select a personal account, model, repository, existing session, event source or
self-management authority. It targets the current web coordinator, using current
bot instructions, grants and models on every admission. Restart therefore changes
the destination without changing a schedule. Shared bots use their shared
coordinator; historical bots retain their original audience conversations.

Can configure manages definitions; Can use reads run history and is additionally
required for Run now. The canonical owner and execution payer remain the bot
creator. Mutation receipts identify the actual editor. The personal/shared
automation library excludes bot definitions, including for the creator.

Creation and edits save paused intent. Enable captures the original bot billing
grant, and the existing synchronization workflow reconciles Temporal schedules.
Occurrence receipts, rate limits, revision fences and generated-message
provenance are shared with ordinary automations. Paused/archived bots skip work;
occurrences before the last resume are not backfilled. Removing a schedule
retains its canonical history and does not stop work already admitted.

This requires existing-product mode and its PostgreSQL/Temporal services.
Standalone interval automations are not an alternative bot scheduler.
In a bot's web coordinator or verified Slack task, an individual with Can use and Can configure may
list, preview, create, edit, enable, pause and remove its calendar schedules.
Every chat mutation uses the SDK's approval-required toolset and the existing
requester-specific approval controls. The exact approved call resumes through
persisted bot input ancestry; current membership, bot grants and original billing
authority are checked again before mutation. Rejection creates no definition or
effect receipt. Tool input cannot select another bot or a personal schedule.

Slack management keeps the original verified sender, source thread and root
task. Its catalog checks current configuration permission through a durable
operation, and execution checks it again. The existing signed approve/reject
commands resume the exact SDK call. A different thread cannot approve it.
Historical isolated Slack roots can manage schedules without merging their
conversation or memory with web. A Temporal patch preserves older workflows'
tool catalogs.

Scheduled work, delegated runs and managed child conversations
cannot create schedule authority. Chat-created schedules are saved paused;
enabling is a separate reviewed change. A workflow patch keeps existing bot
histories on their original tool catalog during replay.

Event-triggered bot work, delegated automation grants and Slack automation
destinations remain unsupported. Creating a schedule from Slack does not
automatically send its later results to Slack.
