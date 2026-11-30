# Bot deletion

The creator or a current individual administrator can irreversibly remove a bot.
Can use, Can configure and Can share alone do not grant deletion. An administrator
can submit the deletion without acquiring access to the bot's conversation.
The request names the current bot, includes its reviewed revision and carries a
retry key. A stale confirmation fails; a retry of the same accepted request
returns its durable status. Archiving first is not required.

The first transaction changes the bot to `deleting`, advances its authority
revision, removes memberships, revokes connection grants, erases bot-owned
credential values and local Slack credentials, retires bot automations, and
uses the existing session-deletion/Stop path for every linked coordinator and
child. Ordinary session restore cannot restore bot sessions. A replay of the
original create request cannot recreate a deleted bot.

The existing coordinator reconciliation loop retries cleanup. It waits for
execution and computer operations to relinquish ownership, then removes saved
memory across every audience and historical grant scope using Harness's public
versioned file operations. Memory writers take the canonical source lock before
the same bot lock, so a write admitted before deletion finishes before deletion's
authority transaction; a later write cannot recreate a file. Cleanup is bounded
and retryable, including a crash between SDK deletion and the native commit.
Native execution protocol 24 fences older writers that lack this lock.

Cleanup clears the primary chat projection, coordinator/child plan lists,
instructions, model defaults and the usage-limit setting. The bot and session
identities remain inaccessible tombstones to preserve referential integrity,
idempotency, attribution and accounting. The creator can inspect deletion status;
shared members can no longer inspect the bot at all.

This is irreversible application removal, not a compliance erasure API. Billing,
audit records, immutable execution receipts, Harness checkpoints and nested
delegate planning records, Temporal histories, backups and shared content-addressed
objects retain their existing retention rules. Computer references remain for
operational tracking and their configured provider lifetime. Already-dispatched
external actions can finish. Published PRs, external messages and connected
personal accounts are not deleted. Local Slack disconnection does not uninstall
the app in Slack or revoke a key at its provider.

Bot automations use the existing `deleted` binding and pending synchronization
mechanism to remove tracked Temporal schedules. Their retained definition is
redacted and cannot be reactivated through a deleted bot.

The Memory and Work read projections also use explicit authorization transactions.
Without that transaction, an actual existing-product deployment rejected these
reads before the canonical identity check, despite the standalone fixture passing.

## Verification

Focused tests cover creator/admin authorization, independent permissions, name
and revision conflicts, stable retries, irreversible restoration/creation fences,
all-audience memory removal, isolation of another bot, active/queued children,
storage outages, real PostgreSQL memory-write serialization, secret-handle
revocation and schedule retirement. Browser cases cover name confirmation,
cancellation, status transitions, stale dialogs and permission loss in both
themes at 1440, 768 and 320 pixels.

Actual application proof runs the baseline and final revisions sequentially
against the same isolated PostgreSQL, Temporal and S3 state, using the approved
development gateway. The real model saves memory and starts a separate child
that waits for a human answer. The final application shows those same records,
then deletes the bot through its settings or authenticated service endpoint.
Safe local inputs replace external sign-in delivery; they do not replace the
application, model, scheduler or broker.
