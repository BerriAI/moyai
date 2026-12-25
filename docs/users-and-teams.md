# Add users and teams

Teams come from LiteLLM and, with single sign-on, from your identity provider's groups. Connect [Microsoft Entra ID](connect-entra.md) or [Okta](connect-okta.md), and [connect LiteLLM](connect-litellm.md) first.

1. Create teams in LiteLLM and grant access to the models and MCP servers they need. Use the same team ID in the group claim and LiteLLM, or configure LiteLLM's alias mapping. People can be in several groups. See [Several groups](#several-groups) for how Moyai picks the team.
2. Use group assignments in your identity provider for bulk onboarding. Assign the pilot group to the Moyai app first and verify that its users land in the expected team with the right models and MCP tools. Then assign the remaining groups in waves. SSO users appear as members in **Settings → People & access → Users** at first sign-in. For an individual password account, choose **Add user** and enter its LiteLLM team ID in **Team**.
3. From **Settings → People & access → Users**, admins can change roles, reset passwords for password users, or disable or remove users. Each user can see their team under **Settings → People & access → Team members**. Change SSO team membership in your identity provider.
4. Beyond the built-in Admin and Member roles, admins can define custom roles from **Settings → People & access → Roles & permissions** that grant any subset of the admin surfaces, such as workspace-wide usage, managing users, integrations, and more. See [Custom roles and permissions](custom-roles.md).

## Several groups

With token exchange, Moyai asks LiteLLM at sign-in which of the person's groups are teams they can use, and ignores the rest, such as an all-staff group. Someone with several teams starts on the first one in alphabetical order and can change it from the account menu, under **Team**. Moyai remembers the last team they used and names it on every LiteLLM request, in the `x-litellm-team-id` header, so models, access, and spend follow that team. If you filter that header between Moyai and LiteLLM, allow it.

Each team is a separate Moyai account, so sessions, automations, bots, and personal connections stay with the team they were made in. Automations keep running on their own team after a switch or a sign-out, because each account keeps its own login and Moyai renews an expired one when an automation starts. If the login cannot be renewed because the person left the team, or because the identity provider refuses, the team's automations still start but lose the person's MCP tools, secrets, and GitHub access. This takes effect once the current token expires. Signing in on that team again restores them. If the identity provider sends no refresh token, automations follow the person's current team once the login expires.

People already signed in get the choice at their next sign-in. Someone whose first group was not a LiteLLM team moves to a new account then, and that group's automations keep running under the old one.

If none of the groups is a LiteLLM team, or Moyai does not use token exchange, Moyai takes the first group in alphabetical order and sends no team header. In that case, send only one group per person.
