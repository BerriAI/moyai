# Sign-in requirements

- Sign in once. Logout, restarts, expiry, and token renewal never re-ask a linked Slack profile.
- If a sign-in is ever required, the prompt says when the last one was and why it stopped working.
- A crash during token rotation is not a revocation; one sign-in recovers.
- Accounts are team-scoped (spend isolation); the Slack link is person-scoped and heals to the newest sign-in, any team.
- With several groups, offer only the ones LiteLLM accepts as teams, and never name an unknown group in the team header, because LiteLLM can be set to create it.
- An automation belongs to the account that made it, and that account's saved login says which team it is on. Switching teams or signing out never changes that. Losing the team ends the automation's use of the person's access.
- A working link never moves, disabled users stay refused, tokens never leave sealed grant rows.
- Known gap: a crash in the rotation-to-commit instant still loses the token chain; needs a reuse grace window on the gateway.
