# Sign-in and profile-link requirements

What sign-in must guarantee for people using Moyai from a linked workspace
profile (Slack). Each requirement names the tests that enforce it; change the
behavior and the named test together.

## R1 — Sign in once

A person signs in interactively once. Browser logout, server restarts, session
expiry, and routine credential renewal never ask a linked profile to sign in
again.

Enforced by: `slack/slack.test.ts` "signed mentions survive logout, restart,
expiry and refresh without another Slack link".

## R2 — A re-ask explains itself

When a sign-in genuinely is required, the prompt says when the last sign-in
was and why it stopped working (`rejected` by the gateway, `interrupted` by a
restart mid-renewal, or `expired`). The grant records `signedInAt`,
`parkedAt`, and `parkReason` to answer that.

Enforced by: `workspace/sign-in-notice.test.ts`,
`gateway/login-resilience.test.ts` "a rejected refresh parks the account with
an explanation…".

## R3 — A crash is not a revocation

Gateway refresh tokens are single-use. The renewal attempt is committed
before the token is spent, so a replay after a crashed commit is recorded as
an interrupted refresh — not treated as a revoked account — and one sign-in
recovers. The token exchange itself stays serialized under the per-user grant
lock, so there is no double-spend between replicas.

Enforced by: `gateway/login-resilience.test.ts` "a crash between token
rotation and the store commit reads as an interrupted refresh…".

## R4 — Team-scoped accounts, person-scoped links

Account ids hash the team so an old automation can never silently spend on a
newly selected team. The profile link, however, belongs to the person: each
sign-in records the person's (team-agnostic) subject → newest account in the
`SubjectIndex`, and a link whose account can no longer work heals to the
newest one on the next mention. A working link never moves, only the subject
recorded at link time can heal it, and directory-disabled people stay
refused.

Enforced by: `gateway/login-resilience.test.ts` "the newest sign-in is
reachable by subject…", `slack/slack.test.ts` "a mention explains a lapsed
sign-in and heals the link after a team switch", and
`gateway/login.test.ts` "rotates once across concurrent callers … refuses a
changed team".

## R5 — Credentials stay out of reach

Grant rows and session cookies are sealed; prompts, Slack replies, and the
subject index never carry tokens — the index stores only an account id.

Enforced by: `gateway/subject-index.test.ts` and the secret-leak assertions
in `gateway/login.test.ts`.

## Known gap

A crash in the instant between the gateway's token rotation and the store
commit still loses the new refresh token (R3 only makes the loss honest and
recoverable with one sign-in). Closing it fully needs a short reuse grace
window for rotated refresh tokens on the LiteLLM gateway side.
