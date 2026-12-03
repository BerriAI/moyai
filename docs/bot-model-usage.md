# Bot model usage and limits

The [canonical bot architecture contract](moyai-bots-design.md) defines shared
knowledge, authority, audience, failure and release semantics.

Creators and current individual administrators can read a bot's monthly model
spending and set its USD limit. Can use, Can configure and Can share do not grant
financial access. Administrative financial access does not confer access to
private bot names, instructions, transcripts or session identifiers.

The bot settings page appears only where the person already has access to the
bot. The financial endpoint also permits an administrator with the bot's ID.
An organization-wide financial inventory is a separate follow-up.

## Accounting and enforcement

- The calendar window is a UTC month, determined by request admission time.
  Reset requires no scheduled mutation. Prior-month prices remain prior-month
  usage, including prices recovered after the reset.
- Retained `BotSession` ownership includes coordinator generations, children,
  Slack audiences and scheduled work. It is not filtered by current visibility
  or lifecycle state. Deletion must retain this financial ownership metadata.
- Reports project the existing `InferenceUsage` and product admission records
  through canonical billing reconciliation and totals. Exact decimal strings
  remain available; the UI uses the existing dollar formatter for display.
  Reports fail visibly beyond the existing 50,000-record diagnostic bound.
- Enforcement sums validated, unique receipts in the existing product admission
  ledger with PostgreSQL `NUMERIC`. There is no second spending ledger, price
  estimator, budget scheduler or new dependency.
- Limit updates and inference admission serialize on the bot row. Every new
  physical model request checks current policy before any outbound bytes,
  including calls from children, Slack, schedules and approval continuations.
  New human/scheduled inputs check too; duplicate input receipts remain stable.
- A limit is an **admission threshold**, not a prepaid reservation. New requests
  stop after recorded spending reaches it. Requests admitted earlier can finish
  and exceed it. Lowering a limit never cancels or discards already-paid output.
  No automatic replay occurs when the limit changes.
- Finished requests with unresolved prices block further capped spending until
  canonical receipt recovery resolves them. Known-unsent attempts do not count.
  Unknown prices are never displayed as zero. No limit leaves existing behavior
  unchanged. Zero blocks new requests even before the first charge.
- Financial amounts are not included in shared-user budget errors. Current
  creator/admin authorization is checked again before releasing report data.

The additive v44 table stores only the optional limit. Existing bot revision
checks and encrypted audit records retain the editor. Protocol 22 prevents an
older broker from silently ignoring the policy.

## Coverage limits

This is model spending only. Computer, storage and connected-service costs are
not allocated to bots. The creator remains payer; included quotas, separate
enterprise budgets, billing-cycle configuration, projections and additional
usage requests are not implemented. Standalone mode reports recorded native
usage but cannot configure a limit without product inference admission.

This is one capability toward Devin parity, not full usage/billing parity.
In-flight overshoot and financial-authority rules are explicit Moyai semantics;
Devin's exact in-flight enforcement behavior is not publicly documented.

## Verification

`test_bot_usage.py` checks financial permissions, current administrator roles,
typed HTTP reports and exact input validation. `test_product_bot_usage.py`
uses disposable PostgreSQL to exercise actual inference admission, coordinator
and child accounting, concurrent requests, missing prices, known-unsent retries,
month reset, stale changes, audit and paid-result access.

Browser fixtures test both themes, 1440/768/320px, keyboard submission, stale
drafts, access loss, invalid amounts and late responses after navigation.
These fixtures supplement the baseline/final actual-app demonstration with a
real model; they are not provider or live Slack proof.
