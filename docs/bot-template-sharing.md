# Bot template sharing

A template is an instruction copy, never an access grant. Built-in templates,
private drafts, organization templates and public snapshots all use the normal
private-bot creation flow. They copy only the name, description, avatar and
instructions. They do not copy accounts, secrets, memory, history, peer grants,
Slack installations or automations.

## Draft and review

The creator requests a draft from an active bot's General settings. The bot must
have no other human members, incoming peer grants or installed Slack app.
Admission creates the template and its ordinary native turn in one transaction,
with a stable request key. The configured model and native usage accounting,
dispatch, Temporal execution and replay are reused.

The final SDK capability restricts this particular root turn to
`bot_template_draft`. Its request-only model context includes the sealed role
configuration and the current drafting tool exchanges. It excludes prior
conversation history, injected memory, account descriptions and other private
context. A draft cannot execute connected tools or publish itself. Ordinary
bot turns retain their existing tools and context.

The creator reviews and edits the complete prompt before publication. Model
generalization is helpful but is not a guarantee that a prompt contains no
private information. Publication requires a separate human request,
acknowledgment and matching template revision.

Drafts and review changes are encrypted at rest. Publication and saving check
current canonical authority. The existing native source/actor/bot/session fence
serializes model writes against revocation. Publication locks the creator,
source bot and template so concurrent source sharing cannot bypass eligibility.
An exact tool retry never overwrites later human edits.

## Organization library

Signed-in individual users can read organization templates. Private drafts are
visible only to their author, including when another user is an administrator.
The author can edit, publish, withdraw or delete a template. Administrators can
rename or delete organization templates, but cannot rewrite their instructions
or publish on the author's behalf.

Templates remain independent of the source after publication. Later source
sharing does not remove already published content. A source that is no longer
private cannot publish another snapshot. Withdrawing a template removes its
library visibility; existing copied bots are unchanged.

Deletion removes the template's current content and library entry. Encrypted
review evidence is retained in the audit table; this is not a permanent-erasure
operation.

## Public snapshots

The explicit public action signs a self-contained snapshot of the reviewed
content, author display name and creation time with the existing `itsdangerous`
library, SHA-256 and a domain-specific salt. It uses an uncompressed serializer
to avoid decompression of attacker-controlled link data. No new token storage
or cryptographic algorithm is introduced.

The snapshot is carried in a URL fragment, not a query or path. The public page
sends it to the typed preview endpoint in a bounded request body. The server
checks its signature before parsing the payload and again on bot creation.
Opening the page only renders inert text; it creates no bot and runs no prompt.

Links have no per-template expiration, edit or revoke operation. Editing,
withdrawing or deleting the source template cannot change previously issued
links. Operational replacement of the installation's signing key invalidates
its old signatures. A different Moyai installation cannot verify this
installation's links. Visitors can inspect the public prompt, while creating a
bot in the issuing installation requires its normal sign-in.

The application exempts only `/bot-template`, the read-only
`POST /api/public/bot-template-preview`, `appearance.js` and content-addressed
static assets from its product access gate. Creation, private reads and other
application APIs keep their existing authentication and CSRF checks. Origin
checks and response security headers also apply to public previews.

If a reverse proxy or Cloudflare Access policy protects the whole hostname,
operators must permit these public preview paths at that layer for anonymous
visitors to reach them. This code does not change edge policies or deployments.
Avoid recording public-preview request bodies in external access logs.

## Schema and verification

Schema v51 adds the template and encrypted change tables, through both the
explicit product migration registry and the frozen additive expansion registry.
Earlier version receipts and plan identities are preserved.

Relevant supplementary tests:

```sh
uv run pytest native/tests/test_bot_templates.py \
  native/tests/test_bot_template_public.py native/tests/test_bot_template_temporal.py
MOYAI_TEST_POSTGRES=postgresql://... uv run pytest \
  native/tests/test_product_bot_templates.py \
  native/tests/test_native_online_schema.py \
  native/tests/test_native_additive_schema.py \
  native/tests/test_product_schema_versions.py
node --test --test-concurrency=1 tests/browser/native_bot_templates.cjs
```

These tests exercise authority, concurrent edits and source sharing, prompt
isolation, SDK/Temporal replay, signed-link tampering, inert rendering,
publication review, stale-state recovery, keyboard operation and responsive
layouts. Actual local application/model before-and-after proof is a separate
release requirement.
