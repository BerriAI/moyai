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
- The pin button is hover-revealed like the row actions menu, but stays visible and accent-colored while pinned (`aria-pressed="true"`).
- The toggle applies optimistically and rolls back with an error toast if the request fails.

## Clearing Needs you

- A row held in Needs you by a failed run or a blocked goal has a "Mark done" checkmark beside the pin, hover-revealed the same way. It sets `boardStage: "done"`, so the board moves the card to Finished too.
- On a family head it clears every blocked session in the family. A family waiting on an approval, or on someone else's shared session, has no checkmark.
- A cleared session keeps its muted "Failed" or "Goal blocked" label and follows the normal Recent and Archive rules. Its next turn clears the mark, so a new failure returns to Needs you.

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
