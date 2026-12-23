# Add users and teams

Teams come from LiteLLM and, with single sign-on, from your identity provider's groups. Connect [Microsoft Entra ID](connect-entra.md) or [Okta](connect-okta.md), and [connect LiteLLM](connect-litellm.md) first.

1. Create teams in LiteLLM and grant access to the models and MCP servers they need. Use the same team ID in the group claim and LiteLLM, or configure LiteLLM's alias mapping. Moyai picks one team per sign-in, taking the first group in alphabetical order if there are several. Filter the claim to one Moyai team group per user so both systems resolve the same team.
2. Use group assignments in your identity provider for bulk onboarding. Assign the pilot group to the Moyai app first and verify that its users land in the expected team with the right models and MCP tools. Then assign the remaining groups in waves. SSO users appear as members in **Settings → People & access → Users** at first sign-in. For an individual password account, choose **Add user** and enter its LiteLLM team ID in **Team**.
3. From **Settings → People & access → Users**, admins can change roles, reset passwords for password users, or disable or remove users. Each user can see their team under **Settings → People & access → Team members**. Change SSO team membership in your identity provider.
