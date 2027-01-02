# Connect Microsoft Entra ID

Set up single sign-on so your team signs in to Moyai with Microsoft Entra ID (formerly Azure AD). You need a Moyai admin and an Entra **Cloud Application Administrator**. The Moyai server needs outbound HTTPS to `login.microsoftonline.com`.

## Connect

1. Make sure one Moyai admin can sign in with a password. If people should call LiteLLM with their own access, choose **Token exchange** in **Settings → AI Gateway** first.
2. Open **Settings → People & access → Single sign-on** and choose **Microsoft Entra ID**.
3. Choose **Copy code and open Microsoft**, paste the code, sign in and approve. Microsoft shows **Microsoft Graph Command Line Tools**, its own setup app.
4. Back in Moyai, choose **Assign groups** and assign one group per Moyai team. Nobody can sign in with Microsoft until you do. With token exchange, assign the same groups to the LiteLLM app and add the **LiteLLM environment** and **LiteLLM config** values to LiteLLM.
5. Use each group's object ID as its team ID in LiteLLM. To show a readable name in Moyai, set an alias in **Settings → People & access → Teams**.
6. Open Moyai in a private window and sign in. For password sign-in, open `/?local`.

Moyai creates a single-tenant app with its redirect URI, groups claim, client secret and admin consent. It asks for `Application.ReadWrite.All` and `DelegatedPermissionGrant.ReadWrite.All` to do that. It uses the approval once and does not store it. If a step fails or you leave the page before it finishes, it deletes the apps it created. Entra keeps them under **App registrations → Deleted applications** for 30 days.

Whether setup finishes or not, Entra keeps your approval of those two permissions for **Microsoft Graph Command Line Tools**. Moyai does not need it after setup. To remove it, [revoke the app's permissions](https://learn.microsoft.com/entra/identity/enterprise-apps/manage-application-permissions) with PowerShell or Microsoft Graph, because the Entra admin center cannot revoke one person's approval. Microsoft's sample script removes everyone's approvals for that app, so limit it to your account if other people use Microsoft Graph PowerShell. Your approval can also include permissions you gave that app for other work. Removing it removes those too, and Microsoft asks again the next time you need them.

The client secret expires on the date Moyai shows. Before then, choose **Change provider → Microsoft Entra ID** and connect again, then assign the groups to the new app and delete the old one.

If your organization blocks device codes, choose **Enter details by hand** and follow the steps below.

## Set up by hand

### Choose how Moyai calls LiteLLM

| In **Settings → AI Gateway** | What you register in Entra |
| --- | --- |
| **Service account token**: everyone shares one LiteLLM key | One app: **Moyai**. Skip step 3. |
| **Token exchange**: each person's Entra token goes to LiteLLM | Two apps: **Moyai** and **LiteLLM API**. Follow every step. |

**Personal virtual keys** only work with password accounts, so choose one of these two before moving people to SSO.

Use two apps for token exchange. With one app acting as both client and API, sign-in works but Entra can refuse to renew the token about an hour later (`AADSTS90009`).

### 1. Register Moyai

1. As the Moyai admin, open **Settings → People & access → Single sign-on**, choose **Microsoft Entra ID**, then **Enter details by hand**, and copy the **Redirect URI**. It ends in `/auth/oidc/callback`. Keep the page open.
2. In the [Entra admin center](https://entra.microsoft.com), open **App registrations → New registration**. Name it `Moyai` and choose **Accounts in this organizational directory only**. Under **Redirect URI**, choose **Web** (not single-page application) and paste the URI.
3. From **Overview**, copy the **Application (client) ID** and **Directory (tenant) ID**.
4. Under **Certificates & secrets**, add a client secret and copy its **Value**. Note when it expires. Sign-in stops on that date unless you save a new secret in Moyai first.

### 2. Send groups as teams

1. In the `Moyai` registration, open **Token configuration → Add groups claim**. Choose **Groups assigned to the application**, and leave the ID token value as **Group ID**.
2. On the same page, choose **Add optional claim → ID → email**.
3. Open **Enterprise apps → Moyai → Properties** and set **Assignment required** to **Yes**. Under **Users and groups**, assign one group per Moyai team.

Entra sends each group's **object ID**, not its name. Use that object ID as the team ID in LiteLLM. To show a readable name in Moyai, set an alias in **Settings → People & access → Teams**.

- Assign people to groups directly. Entra does not count nested groups for this option.
- Put each person in one assigned group. Moyai uses one team per sign-in and picks the first ID alphabetically.
- Assigning groups needs Entra ID P1 or P2. Without it, choose **Security groups**. Entra then leaves the claim out for anyone in more than 200 groups, and they sign in without a team.

### 3. Let LiteLLM accept Entra tokens (token exchange only)

If LiteLLM already accepts Entra JWTs, reuse that registration. **Do not change its token version or claims without checking who else uses it.** Changing the version changes `iss` and `aud` for every existing caller.

1. Register a second app named `LiteLLM API` with no redirect URI. Under **Expose an API**, accept the default **Application ID URI** and add a scope named `access_as_user`.
2. Under **Manifest**, set `requestedAccessTokenVersion` to `2`.
3. Under **Token configuration**, add the same groups claim for the **Access** token and the optional **email** claim for **Access**. Assign the same groups to this app under **Enterprise apps**. Entra builds an access token from the API's settings, not from Moyai's.
4. In the `Moyai` registration, open **API permissions → Add a permission → My APIs → LiteLLM API**, select `access_as_user`, then **Grant admin consent**.
5. Configure LiteLLM [JWT authentication](https://docs.litellm.ai/docs/proxy/token_auth) (LiteLLM Enterprise):

```bash
JWT_PUBLIC_KEY_URL=https://login.microsoftonline.com/<TENANT_ID>/discovery/v2.0/keys
JWT_ISSUER=https://login.microsoftonline.com/<TENANT_ID>/v2.0
JWT_AUDIENCE=<LITELLM_API_CLIENT_ID>
```

```yaml
general_settings:
  enable_jwt_auth: true
  litellm_jwtauth:
    user_id_jwt_field: oid        # same user ID as LiteLLM's own Microsoft sign-in
    user_email_jwt_field: email
    team_ids_jwt_field: groups
    user_id_upsert: true
```

An existing registration that issues version 1 tokens uses different values. Set `JWT_ISSUER` to `https://sts.windows.net/<TENANT_ID>/` with the trailing slash, and set `JWT_AUDIENCE` to the `aud` in its tokens, usually `api://<LITELLM_API_CLIENT_ID>`.

### 4. Turn on SSO in Moyai

Make sure one admin can sign in with a password. On the same page, enter:

| Field | Value |
| --- | --- |
| **Directory (tenant) ID** | From the `Moyai` app's **Overview**. Use the ID, not a domain name. |
| **Application (client) ID** | From the same page |
| **Client secret** | The secret's **Value** |
| **How Moyai calls LiteLLM** | **With one shared key**, or **As the person signed in** for token exchange |
| **LiteLLM API scope** | Token exchange only: `api://<LITELLM_API_CLIENT_ID>/access_as_user` |

Moyai builds the issuer and scopes from these. One Moyai connects to one tenant.

Choose **Enable SSO**. Then choose the matching method in **Settings → AI Gateway**. Open Moyai in a separate browser session and check that Microsoft signs you in, your team appears under **Settings → People & access → Team members**, and the model picker loads. For password sign-in, open `/?local`.

## Configure at install time

Create a Secret named `moyai-entra` in the `moyai` namespace with key `MOYAI_SSO_CLIENT_SECRET`, then replace the `auth` block in [your Moyai values](deploy.md#install-moyai):

```yaml
auth:
  mode: accounts
  sessionSecretExistingSecret: moyai-session
  sso:
    issuer: https://login.microsoftonline.com/<TENANT_ID>/v2.0
    clientId: "<MOYAI_CLIENT_ID>"
    clientSecretExistingSecret: moyai-entra
    # Token exchange only:
    scopes: "openid profile email offline_access api://<LITELLM_API_CLIENT_ID>/access_as_user"
```

The install script has no scopes option. For token exchange, use Helm values or enter the **LiteLLM API scope** in Settings. On a fresh install, the first person to sign in becomes admin, so assign only that person until they do.

## Troubleshooting

| What you see | Likely cause |
| --- | --- |
| "Moyai could not read OpenID Connect discovery" | The tenant ID is wrong, or the server cannot reach `login.microsoftonline.com`. With Helm values, check that the issuer uses the tenant ID and ends in `/v2.0`. |
| `AADSTS50105` on the Microsoft page | The person is not in a group assigned to the app. |
| `AADSTS50011` on the Microsoft page | The redirect URI does not match exactly, or it was not added under **Web**. |
| "Sign-in failed" right after turning on token exchange | The **LiteLLM API scope** is missing, so Entra returned a Microsoft Graph token that Moyai cannot verify. |
| "Sign-in failed" for everyone, after months of working | The client secret expired. |
| Signed in, but no team | No assigned group, a nested group, or more than 200 groups. The server log says `no usable team claim`. |
| LiteLLM returns 401 | Compare `iss` and `aud` in the access token with `JWT_ISSUER` and `JWT_AUDIENCE`. |
| Models stop loading about an hour after sign-in | One app is both client and API. Use two apps. |

Next, [add users and teams](users-and-teams.md).
