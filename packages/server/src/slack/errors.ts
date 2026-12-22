import { WorkspaceError } from "../workspace/messages.js"

export const slackAccessErrors: ReadonlySet<string> = new Set([
  "access_denied", "account_inactive", "channel_not_found", "ekm_access_denied", "invalid_auth",
  "missing_scope", "no_permission", "not_allowed_token_type", "not_authed", "not_in_channel",
  "org_login_required", "restricted_action", "team_access_not_granted", "thread_not_found",
  "token_expired", "token_revoked",
])

export class SlackInstallationError extends WorkspaceError {
  constructor(message: string) { super(message, 409) }
}
