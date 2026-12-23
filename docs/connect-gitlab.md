# Connect GitLab

Moyai works with GitLab.com or a self-managed GitLab instance next to GitHub. Admins configure GitLab in **Settings → Connections → Workspace apps → Git providers → GitLab**, and users link their GitLab accounts so sessions can clone projects, push branches and open merge requests as those users.

## Configure GitLab in Settings

1. In GitLab, create a confidential OAuth application (**User Settings > Applications** for a personal app, or **Admin Area > Applications** for an instance-wide app). Set the redirect URI to your Moyai public URL followed by `/api/gitlab/oauth/callback` (shown in the **Configure GitLab** dialog) and select the `api` scope.
2. Optional: create a bot identity for unlinked users and automations. This can be a group or project access token with the Developer role and the `api` scope, or a service account token. Without one, only linked users can work with GitLab projects.
3. In Moyai, open **Settings → Connections → Workspace apps → Git providers → GitLab** as an admin and choose **Configure GitLab**:
   - **Instance URL**: the `https://` root of your GitLab instance (defaults to `https://gitlab.com`). Plain HTTP and instances served under a relative URL root (`https://example.com/gitlab`) are not supported.
   - **OAuth Application ID** and **OAuth Client Secret**: from step 1 (optional when using a bot token only).
   - **Bot token**: optional token from step 2. Used when the requester has no linked GitLab account. Moyai ignores merge request notes written by this identity.

Moyai encrypts the saved credentials using the deployment session secret and applies changes immediately without a server restart.

The server and the git relay need network access to the GitLab host. Sandboxes never receive a GitLab token. Clones and pushes go through the Moyai git relay, which uses the same per-turn grants and single-ref push check as GitHub.

## Link your GitLab account

Open **Settings → Connections → Your accounts → Git providers → GitLab**, choose **Link account**, and authorize on GitLab. Back in Moyai, choose **View projects** to see the projects where you have the Developer role or higher. Choose **Disconnect** to remove the link. To revoke the token on GitLab as well, use **User Settings > Applications** there.

In a session, GitLab projects appear in `.moyai/repositories.json` with a host-qualified `fullName`, such as `gitlab.example.com/payments/core/api`. Nested groups are supported. Agents clone from `https://gitlab.example.com/<group>/<project>.git`, commit on a feature branch, and call `open_pull_request` with that `fullName` as the repository. Moyai pushes the commit and opens a merge request against the project's default branch, or the requested base branch. A draft request opens as a `Draft:` merge request.

## Receive GitLab webhooks

In **Settings → Connections → Workspace apps → Git providers → GitLab**, open **Set up webhook** (or **Manage webhook**) under **GitLab webhooks** to generate or save a signing secret, then add a project or group webhook in GitLab:

- **URL:** the Webhook URL shown in the dialog (`<your Moyai public URL>/hooks/gitlab`).
- **Secret token:** the signing secret you generated or saved in Moyai.
- **Triggers:** Merge request events, Comments, Pipeline events and Job events.

Moyai then tracks merge requests opened from sessions. Agents can use `watch` with the host-qualified repository and the merge request IID to wake on comments and completed pipelines or jobs. A note wakes a session only when its author has linked their GitLab account to Moyai. Duplicate deliveries are ignored, and a failed delivery is released so a redelivery is processed.

## How it fits together

GitHub and GitLab both implement the `GitProvider` interface in `packages/server/src/git-providers/types.ts`. Its facets are credentials, repositories, changes and webhooks, plus account linking and admin configuration. Each provider translates its own API into shared types. Merge request tracking, session wakes, push grants, the git relay and the workspace catalog are shared code that only sees those types.

## Add another provider

1. Add its ID to `GitProviderId` in `types.ts`, and write a class that implements `GitProvider`. `gitlab.ts` is the example to follow.
2. List its factory in `git-providers/index.ts`. The server then registers `/api/<id>/*`, `/api/admin/integrations/<id>*`, `/hooks/<id>`, the relay host, the catalog and the `watch` tool for it.
3. Add its ID to `GitProviderId` in the web client's `v2-api.ts`, its metadata to `gitProviders` in `GitProviderAccess.tsx`, and its `<id>` and `<id>_error` return parameters to `appRoute.ts`.

`registry.test.ts` runs a made-up Bitbucket provider through the shared code, so a change that hardcodes a provider there fails a test.
