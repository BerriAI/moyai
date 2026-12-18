# Add users and teams

Teams come from LiteLLM and, with single sign-on, from Okta groups. [Connect Okta](connect-okta.md) and [Connect LiteLLM](connect-litellm.md) first.

1. Create teams in LiteLLM and grant access to the models and MCP servers they need. Use the same team ID in the Okta claim and LiteLLM, or configure LiteLLM's alias mapping. Moyai picks one team per sign-in, taking the first group in alphabetical order if there are several. Filter the claim to one Moyai team group per user so both systems resolve the same team.
2. Use Okta group assignments for bulk onboarding. Assign the pilot group to the Moyai app first and verify that its users land in the expected team with the right models and MCP tools. Then assign the remaining groups in waves. SSO users appear as members in **Settings → Users** at first sign-in. For an individual password account, choose **Add user** and enter its LiteLLM team ID in **Team**.
3. From **Settings → Users**, admins can change roles, reset passwords for password users, or disable or remove users. Each user can see their team under **Settings → Team members**. Change SSO team membership in Okta.
4. Beyond the built-in Admin and Member roles, admins can define custom roles from **Settings → Roles & permissions** that grant any subset of the admin surfaces — reviewing feedback, workspace-wide usage, managing users, integrations, and more. See [Custom roles and permissions](custom-roles.md).
