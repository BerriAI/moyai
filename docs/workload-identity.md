# Workload identity (OIDC)

Give Moyai sessions access to AWS IAM roles, GCP service accounts, HashiCorp Vault, and your own APIs without putting any static cloud credential in a sandbox. With workload identity enabled, the Moyai server acts as an OIDC issuer: every active turn can mint short-lived identity tokens (JWTs, 5-minute lifetime) signed by your deployment. Your cloud provider verifies a token against the deployment's published JWKS and exchanges it for temporary, scoped credentials. Tokens expire on their own — there is nothing to rotate or revoke when a session ends.

Each token carries the session's identity: `user_id`, `user_email` (only when the identity provider vouched for it or an admin assigned it), `team_id` (when set), `session_id`, and `run_id`, so provider audit logs tie every cloud action to a specific Moyai session and the person who started it. Tokens can only be minted while the session's current turn is active; the per-turn capability stops working the moment the run finishes or the workspace moves to another sandbox.

## Enable the issuer

Open **Settings → Security & privacy** as an admin and turn on **Enable workload identity** under **Cloud access**. Alternatively, set `MOYAI_WORKLOAD_IDENTITY=true` on the server — the environment value is the default until an admin saves the setting, and saved settings win. Either way the requirements are the same:

- `MOYAI_PUBLIC_URL` must be HTTPS (cloud providers only trust HTTPS issuers) and reachable by the provider, which fetches `/.well-known/openid-configuration` and `/.well-known/jwks.json` from it.
- `MOYAI_SESSION_SECRET` must be set to a random string of at least 32 characters. The RSA signing key is generated on first use and stored encrypted with this secret in the existing database (`app_settings`); in development with an in-memory store it lasts only as long as the server process.

The issuer URL is your public URL, for example `https://moyai.example.com`. Both well-known endpoints are public by design; the token-minting endpoint authenticates a sealed per-turn capability.

## Configure targets in Settings

In the same **Cloud access** section, admins add the cloud access sessions may assume — an AWS IAM role, a Google Cloud or Vault audience, or a custom OIDC audience. Each target has a name, optional notes, an optional team restriction (only that team's sessions learn about it), the subject claims for the token's `sub`, and for AWS a role ARN and optional region. The dialog generates the matching IAM trust-policy JSON to paste into AWS.

Eligible turns learn about their targets and the exact `moyai-oidc` commands to mint credentials. A teammate who starts a turn in someone else's session cannot use the owner's workload identity. Ask the session owner to start the cloud operation, or start your own session. Targets are announcements, not an access-control list: any audience the issuer can mint for remains mintable by a turn that has a grant, so the trust policy on the provider side stays the security boundary.

## Token subjects

The token's `sub` is built from identity claims as space-separated `key:value` pairs. The default subject is `user_id:<owner id>`. Sessions can request other subjects with `--subject-keys` using any of `user_id`, `user_email`, `team_id`, `session_id` — for example `--subject-keys "user_id session_id"` produces `user_id:alex session_id:sess-123`. Scope your cloud trust policies to the subject shape you expect.

## Connect AWS

1. In IAM, create an **OpenID Connect identity provider** with your Moyai public URL as the provider URL and `sts.amazonaws.com` as the audience.
2. Create an IAM role for Moyai sessions with a trust policy like:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Federated": "arn:aws:iam::123456789012:oidc-provider/moyai.example.com" },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": {
        "moyai.example.com:aud": "sts.amazonaws.com",
        "moyai.example.com:sub": "user_id:<the Moyai user id to trust>"
      }
    }
  }]
}
```

Use `StringLike` with a pattern (or drop the `sub` condition) to trust broader subjects, and grant the role only the permissions sessions need.

3. In a session, configure the AWS CLI and SDKs to use the built-in credential helper. Any process in the sandbox can run it; for example, have the harness write `~/.aws/config`:

```ini
[default]
credential_process = moyai-oidc aws-credential-process --role-arn arn:aws:iam::123456789012:role/moyai-sessions
region = us-east-1
```

After that, `aws sts get-caller-identity` works with no stored credentials: every credential request mints a fresh identity token and exchanges it with `AssumeRoleWithWebIdentity`. Options: `--audience` (default `sts.amazonaws.com`), `--session-name` (default `moyai`), `--duration-seconds` (default `3600`, capped by the role), `--region` (regional STS endpoint), `--subject-keys`.

The sandbox needs outbound HTTPS to the STS endpoint to exchange its token, and to any AWS service it uses afterward. If VPC interface endpoints use private DNS, allow TCP port 443 from the sandbox to the endpoint ENI addresses or their subnets in the sandbox network policy and allow the connection in the endpoint security group. For ECR, include the API and registry endpoints; for EKS, include the API endpoint used by the workload. Keep other private destinations blocked.

## Connect other services

`moyai-oidc token --audience <audience>` prints a raw identity token for any service that can trust an OIDC issuer:

- **GCP**: create a Workload Identity Federation pool and provider pointing at the Moyai issuer, map `google.subject` from the token's `sub`, and exchange the token through the STS API or a credential configuration file.
- **Vault**: enable the JWT auth method with `oidc_discovery_url` set to the Moyai issuer and bind roles to the token's claims.
- **Your own API**: verify tokens against `https://<your moyai host>/.well-known/jwks.json`, check `iss` and your chosen `aud`, then authorize from the identity claims.

## Security notes

- Tokens live for 5 minutes and are audience-bound: a token minted for `sts.amazonaws.com` is useless anywhere else.
- Minting requires the turn's sealed capability, which stops working when the run finishes or the session's writer changes. In directory deployments the claims follow the directory's current state: disabling the owner stops minting immediately, and moving them to another team changes the very next token's `team_id`.
- Subject values must be printable ASCII without spaces; a claim value that could impersonate another `key:value` pair is rejected rather than signed.
- `user_email` is only claimed when the email's provenance is trusted: a password account's email is admin-assigned, proxy and LiteLLM deployments get emails from the access proxy or the gateway's own user records, and SSO rows carry the provider's `email_verified` state (refreshed on every sign-in; rows that predate this feature count as unverified until the person signs in again). An SSO email the provider did not verify never enters a token, so it cannot satisfy an email-scoped trust policy.
- Anything running in the sandbox during a turn — including code the harness executes — can mint tokens for this session's identity. Treat the trust policy's subject and the role's permissions as the security boundary, and scope them to the least access the sessions need.
- The deployment signing key is generated server-side, encrypted at rest with `MOYAI_SESSION_SECRET`, and never enters a sandbox. Deleting the `workload_identity_signing` row from `app_settings` rotates it (existing unexpired tokens become invalid).
