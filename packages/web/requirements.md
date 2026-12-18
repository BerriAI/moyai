# Web UI requirements

- The URL is the single source of truth for navigation (active tab, session, and settings section); never mirror route state in React `useState` or hand-roll `window.history` sync.
- Refreshing any page, reloading after a chunk error, or using browser back/forward restores the exact tab, session, or settings section.
- Switching from a session to another tab (such as Skills or Settings) keeps the active session mounted via `React.Activity` so drafts and undo history survive until the user opens a different session.
- SSO redirects and session-expiry bounces save the full in-app route and restore it after sign-in instead of landing on Home.
- OAuth callbacks (`?github=...`, `?slack=...`) normalize to their settings section URL and strip callback query parameters without breaking reload or back navigation.
- All route parsing, formatting, and history navigation go through `src/routing/` backed by `react-router`.
