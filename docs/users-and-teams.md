# Add users and teams

Teams come from LiteLLM and, with single sign-on, from your identity provider's groups. Connect [Microsoft Entra ID](connect-entra.md) or [Okta](connect-okta.md), and [connect LiteLLM](connect-litellm.md) first.

1. Create teams in LiteLLM and grant access to the models and MCP servers they need. Use the same team ID in the group claim and LiteLLM, or configure LiteLLM's alias mapping. Moyai picks one team per sign-in, taking the first group in alphabetical order if there are several. Filter the claim to one Moyai team group per user so both systems resolve the same team.
2. Use group assignments in your identity provider for bulk onboarding. Assign the pilot group to the Moyai app first and verify that its users land in the expected team with the right models and MCP tools. Then assign the remaining groups in waves. SSO users appear as members in **Settings → People & access → Users** at first sign-in. For an individual password account, choose **Add user** and enter its LiteLLM team ID in **Team**.
3. From **Settings → People & access → Users**, admins can change roles, reset passwords for password users, or disable or remove users. Each user can see their team under **Settings → People & access → Team members**. Change SSO team membership in your identity provider.
4. Beyond the built-in Admin and Member roles, admins can define custom roles from **Settings → People & access → Roles & permissions** that grant any subset of the admin surfaces, such as workspace-wide usage, managing users, integrations, and more. See [Custom roles and permissions](custom-roles.md).

## Sharing with teams and organizations

Bots and automations can be shared with the LiteLLM teams and organizations a person belongs to. This is separate from the one team Moyai picks at sign-in, which decides models, budget and knowledge.

- Moyai asks LiteLLM for a person's own teams and organizations with that person's sign-in. This needs single sign-on with token exchange, or a personal virtual key that allows management routes. Otherwise only their sign-in team is offered, and no organizations. That includes `auth.mode=litellm` on a hosted URL, because LiteLLM keeps those sign-ins off its user and team routes.
- Someone is in an organization if they were added to it directly or are in one of its teams. A person can be in several organizations.
- Changes in LiteLLM apply within five minutes. If LiteLLM or the person's sign-in is unavailable, the last answer stands for up to 24 hours. After that only their sign-in team counts. A sign-in team stops counting once LiteLLM has listed the person in it and then no longer does. If Moyai never saw them listed there, it counts until their team changes at sign-in or an admin changes it.
- LiteLLM hides an organization's name from people who are in it only through a team. Moyai shows the name once an admin or direct member has opened it, or if the service account can read it. Until then it says **My organization**.
