# Web UI requirements

Concise, testable expectations for the web UI so behavior does not regress.
Keep this in sync with changes; most items are covered by tests in `test/` and `src/*.test.ts`.

## Session sidebar

- Sessions group by day (Today, Yesterday, then dates), newest first within a group.
- A row's time is the last user message time, falling back to creation time; background activity must not reorder history.
- Child sessions nest under their listed parent; orphaned children stay top-level. Grandchildren flatten into the nearest top-level ancestor's group, one indent deep.
- A child group starts collapsed behind a toggle that counts its sessions and says how many are working, need the user or are blocked. It opens when the user toggles it or opens a session inside it, and never on its own because work inside changed state.
- Within each section and project, two or more runs of one automation collect in a group headed by the automation's name, placed where its newest run sits. Groups start closed in Recent, Archive and projects, and open under Pinned, Needs you and Working; opening one of its sessions opens the group. Search results are not grouped.
- A closed section shows its count and draws none of its rows. The Archive starts closed, so its rows are first drawn when it is opened.
- Opening or closing a section (Pinned, Needs you, Working, Recent, Archive), a project, a child or related group, or an automation group by hand is remembered per browser: it holds when the sidebar closes and reopens, when the list remounts, after a reload, and in other tabs. Only choices made by hand are saved, the most recent 300 of them; anything never toggled keeps its default.
- Opening a session inside a closed project or group reveals it, and a project chosen by the filter reveals its section, for as long as the page stays open. One closed by hand around the open session stays closed until a different session opens inside it. Search results keep their own choice, so a closed Recent cannot hide them.
- Each row shows its source (Moyai, Slack, Child), status, and time. Quiet statuses (idle, paused) are visually hidden but announced to screen readers.
- Slack markup (`Slack · `, `*name* [time]`) stays out of titles; an automatic title is not repeated as the preview.

## Pinned sessions

- Every session row has a pin toggle; the state persists server-side (`PATCH /api/sessions/:id`) and survives reloads.
- Pinned sessions render in a "Pinned" group above folders and day groups, outside child nesting; a pinned session's children still nest under it.
- Unpinning returns the session to its day group.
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
- On small screens the closed menu draws no session rows. Opening it draws the first screenful at once and the rest right after.
- Row controls meet a 44px touch target on coarse pointers or small screens.
- Row buttons carry explicit `aria-label`s including the session title; the selected session is marked with `aria-current="page"`.

## Opening a session

- A long conversation draws its latest messages first, then the earlier history in steps that do not block touches or typing.
- History arriving above keeps the view at the latest message, or at the reader's place once they have scrolled up.
- A finished reply is parsed once. Opening its conversation again draws it without parsing, until about a million characters of newer replies have taken its place.

## Navigation

- The URL is the single source of truth for navigation (active tab, session, and settings section); never mirror route state in React `useState` or hand-roll `window.history` sync.
- Refreshing any page, reloading after a chunk error, or using browser back/forward restores the exact tab, session, or settings section.
- Switching from a session to another tab (such as Skills or Settings) keeps the active session mounted via `React.Activity` so drafts and undo history survive until the user opens a different session.
- SSO redirects and session-expiry bounces save the full in-app route and restore it after sign-in instead of landing on Home.
- OAuth callbacks (`?github=...`, `?slack=...`) normalize to their settings section URL and strip callback query parameters without breaking reload or back navigation.
- All route parsing, formatting, and history navigation go through `src/routing/` backed by `react-router`.

## Connecting an MCP client

- `/connect/mcp` shows the app's name and the address it returns to, and nothing is granted until the person chooses Allow access. Cancel returns to the app with a refusal.
- The request survives a sign-in redirect in the same tab for ten minutes, then the page opens Moyai as usual.
- The page refuses to work inside a frame, and an incomplete link says so instead of opening Moyai.
- Admins list the HTTPS callbacks of hosted MCP apps under Settings → Security & privacy, one per line. Apps on a person’s own computer and the AI gateway need no entry.
- Settings → Connections lists Connected apps only when there is one or when loading them failed. Disconnect asks for confirmation and names the app. A paused approval says so in place of its date, and can still be disconnected.
