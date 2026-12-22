# Connect GitLab

Moyai works with GitLab.com or a self-managed GitLab instance next to GitHub. Users link their GitLab accounts, and sessions can then clone projects, push branches and open merge requests as those users. GitLab is configured with environment variables. It has no admin form in Settings.

## Configure the deployment

1. In GitLab, create an OAuth application. Use **User Settings > Applications** for a personal app, or **Admin Area > Applications** for an instance-wide app. Set the redirect URI to your Moyai public URL followed by `/api/gitlab/oauth/callback`, select the `api` scope, and keep it confidential.
2. Optional: create a bot identity for unlinked users and automations. This can be a group or project access token with the Developer role and the `api` scope, or a service account token. Without one, only linked users can work with GitLab projects.
3. Optional: choose a random webhook secret for merge request and pipeline events.
4. Set these variables on the Moyai server and restart it:

| Variable | Purpose |
| --- | --- |
| `GITLAB_URL` | Base URL, e.g. `https://gitlab.example.com`. Defaults to `https://gitlab.com` when a client ID or bot token is set. It must be the `https://` root of the instance: plain HTTP and instances served under a relative URL root (`https://example.com/gitlab`) are not supported. |
| `GITLAB_CLIENT_ID`, `GITLAB_CLIENT_SECRET` | The OAuth application from step 1. |
| `GITLAB_BOT_TOKEN` | Optional bot token from step 2. Used when the requester has no linked GitLab account. Moyai ignores merge request notes written by this identity. |
| `GITLAB_WEBHOOK_SECRET` | Optional secret from step 3. Required for watches and merge request tracking outside dev mode. |

The server and the git relay need network access to the GitLab host. Sandboxes never receive a GitLab token. Clones and pushes go through the Moyai git relay, which uses the same per-turn grants and single-ref push check as GitHub.

## Link your GitLab account

Open **Settings > Git**, choose **Link account**, and authorize on GitLab. Back in Moyai, choose **View projects** to see the projects where you have the Developer role or higher. Choose **Disconnect** to remove the link. To revoke the token on GitLab as well, use **User Settings > Applications** there.

In a session, GitLab projects appear in `.moyai/repositories.json` with a host-qualified `fullName`, such as `gitlab.example.com/payments/core/api`. Nested groups are supported. Agents clone from `https://gitlab.example.com/<group>/<project>.git`, commit on a feature branch, and call `open_pull_request` with that `fullName` as the repository. Moyai pushes the commit and opens a merge request against the project's default branch, or the requested base branch. A draft request opens as a `Draft:` merge request.

## Receive GitLab webhooks

Add a project or group webhook in GitLab:

- **URL:** your Moyai public URL followed by `/hooks/gitlab`. Admins can copy it from **Settings > Git**.
- **Secret token:** the value of `GITLAB_WEBHOOK_SECRET`.
- **Triggers:** Merge request events, Comments, Pipeline events and Job events.

Moyai then tracks merge requests opened from sessions. Agents can use `watch` with the host-qualified repository and the merge request IID to wake on comments and completed pipelines or jobs. A note wakes a session only when its author has linked their GitLab account to Moyai. Duplicate deliveries are ignored, and a failed delivery is released so a redelivery is processed.

## How it fits together

GitHub and GitLab both implement the `GitProvider` interface in `packages/server/src/git-providers/types.ts`. Its facets are credentials, repositories, changes and webhooks, plus account linking for providers that use a plain OAuth application. Each provider translates its own API into shared types. Merge request tracking, session wakes, push grants, the git relay and the workspace catalog are shared code that only sees those types.

## Add another provider

1. Add its ID to `GitProviderId` in `types.ts`, and write a class that implements `GitProvider`. `gitlab.ts` is the example to follow.
2. Read its settings in `config.ts`, and list its factory in `git-providers/index.ts`. The server then registers `/api/<id>/*`, `/hooks/<id>`, the relay host, the catalog and the `watch` tool for it.
3. Add its ID to `GitProviderId` in the web client's `v2-api.ts`, its name and icon to `gitProviders` in `GitProviderAccess.tsx`, and its `<id>` and `<id>_error` return parameters to `appRoute.ts`.

`registry.test.ts` runs a made-up Bitbucket provider through the shared code, so a change that hardcodes a provider there fails a test.
