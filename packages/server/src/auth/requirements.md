# Sign-in requirements

- Sign in once. Logout, restarts, expiry, and token renewal never re-ask a linked Slack profile.
- If a sign-in is ever required, the prompt says when the last one was and why it stopped working.
- A crash during token rotation is not a revocation; one sign-in recovers.
- Accounts are team-scoped (spend isolation); the Slack link is person-scoped and heals to the newest sign-in, any team.
- A working link never moves, disabled users stay refused, tokens never leave sealed grant rows.
- Known gap: a crash in the rotation-to-commit instant still loses the token chain; needs a reuse grace window on the gateway.
- An MCP client's approval is person-scoped and follows the account: disabling it or changing its password ends the approval, and the client is told to sign in again. A team move ends it while the person is on the new team; moving back before the approval is used again revives it (known gap).
- An MCP client's approval stops working when the single sign-on session it was given from is rejected or replaced by a new browser sign-in, and never lasts past ninety days.
