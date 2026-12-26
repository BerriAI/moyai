# Web UI requirements

Concise, testable expectations for the web UI so behavior does not regress.
Keep this in sync with changes; most items are covered by tests in `test/` and `src/*.test.ts`.

## Session sidebar

- Sessions group by day (Today, Yesterday, then dates), newest first within a group.
- A row's time is the last user message time, falling back to creation time; background activity must not reorder history.
- Child sessions nest under their listed parent; orphaned children stay top-level. Grandchildren flatten into the nearest top-level ancestor's group, one indent deep.
- Each row shows its source (Moyai, Slack, Child), status, and time. Quiet statuses (idle, paused) are visually hidden but announced to screen readers.
- Slack markup (`Slack · `, `*name* [time]`) stays out of titles; an automatic title is not repeated as the preview.

## Pinned sessions

- Every session row has a pin toggle; the state persists server-side (`PATCH /api/sessions/:id`) and survives reloads.
- Pinned sessions render in a "Pinned" group above folders and day groups, outside child nesting; a pinned session's children still nest under it.
- Unpinning returns the session to its day group.

## Participated sessions

- Settled sessions a teammate started and this person joined render in a "Participated" group above "Recent"; "Recent" holds only their own.
- Sessions on the same pull request cluster only with sessions of the same side, own or joined, so neither group hides the other's rows.
- A teammate's session that is working or needs attention still shows in "Needs you" or "Working", one quiet past the archive window still moves to "Archive", and search results stay one flat list.
- The pin button is hover-revealed like the row actions menu, but stays visible and accent-colored while pinned (`aria-pressed="true"`).
- The toggle applies optimistically and rolls back with an error toast if the request fails.

## Clearing Needs you

- Every session in Needs you has an "Acknowledge" checkmark: beside the pin in the sidebar, hover-revealed the same way, and on its board card. It clears the agent's ask without marking the session done, so the session returns to Working, Open PRs, Finished, its pin, its project or Recent.
- On a family head it clears every session in the family that needs the user.
- It clears only the ask on screen, so one the agent has since replaced stays in Needs you.
- The next time the agent asks, the session returns to Needs you.

## Search

- Search matches the session title and last user message; Enter opens the first result.
- Results stay flat — no day groups, no Pinned group, no child nesting — so the visible order matches the ranked order Enter uses.
- On mobile, Escape clears an active search before closing the sidebar.

## Deleting sessions

- Delete always confirms first, naming the session in the dialog.
- The dialog cannot be dismissed while the deletion is in flight.

## Mobile and accessibility

- The sidebar opens as a modal dialog on small screens.
- Row controls meet a 44px touch target on coarse pointers or small screens.
- Row buttons carry explicit `aria-label`s including the session title; the selected session is marked with `aria-current="page"`.
