# Connect Okta

Set up single sign-on so your team signs in to Moyai with Okta. You need an Okta admin and a Moyai admin.

1. As the Moyai admin, open **Settings → People & access → Single sign-on**, choose **Okta** and copy the **Redirect URI**. It ends in `/auth/oidc/callback`.
2. In Okta, create an **OIDC Web Application** with the **Authorization Code** and **Refresh Token** grants. Paste that redirect URI and assign the users or groups that should sign in.
3. Use an Okta authorization server that issues access tokens for LiteLLM. Include the `groups` claim in the ID and access tokens, filtered to the groups you want to use as Moyai teams.
4. In Moyai, enter the **Issuer URL** (for example, `https://example.okta.com/oauth2/default`), **Client ID**, and **Client secret**. Leave **Team claim** set to `groups` if that is what Okta sends. Choose **Enable SSO**, then open Moyai in a separate browser session and verify that it redirects you to Okta. For password sign-in, open `/?local`.

To configure SSO at install time instead, register `https://moyai.example.com/auth/oidc/callback` with your actual Moyai host and create a Secret named `moyai-okta` in the `moyai` namespace with key `MOYAI_SSO_CLIENT_SECRET`. Replace the `auth` block in [your Moyai values](deploy.md#install-moyai) with this one and set the issuer and client ID. With the install script, pass `--sso-issuer` and `--sso-client-id` and set `MOYAI_SSO_CLIENT_SECRET` in its environment instead:

```yaml
auth:
  mode: accounts
  sessionSecretExistingSecret: moyai-session
  sso:
    issuer: https://example.okta.com/oauth2/default
    clientId: "<OKTA_CLIENT_ID>"
    clientSecretExistingSecret: moyai-okta
```

Moyai applies these settings on startup when the Helm settings change. On a fresh install with SSO configured, the first person to sign in becomes admin. Assign only that person in Okta until they sign in.

Next, [add users and teams](users-and-teams.md).
