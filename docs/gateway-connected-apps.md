# Login through LiteLLM Gateway

Connected mode lets a self-hosted Moyai installation use named LiteLLM users and their current model, MCP, skill and agent access. It is opt-in and requires the matching Gateway connected-app implementation. Released API-key or CLI OAuth support alone is insufficient. Keep it disabled until the joint release gates have passed.

## Supported deployment

Use the canonical-product `singlePod` Helm installation. PostgreSQL, Temporal, object storage and the configured sandbox provider are still required. Both applications may run in the same AWS cluster or separate private networks. Browsers and the Moyai broker must reach the same canonical HTTPS Gateway name; an optional private CA can establish TLS trust.

V1 supports private web conversations and inherited subagents. Shared chats, bots, Slack execution, automations, unattended goals, background memory/skill learning, saved local skills and audio transcription are disabled. Imported legacy history has no Gateway team context and is unavailable in this mode. Ordinary personal integrations remain subject to their existing approval and credential policies; a second personal LiteLLM key cannot bypass the connected Gateway.

This changes native execution protocol 26 to 27, canonical schema 24 to 25, and native schema 59 to 60. Upgrade through the existing drained maintenance procedure. The additive tables do not authorize overlapping old/new workers. Changing a legacy installation into connected mode requires a separate data-scope migration; the initializer refuses to reinterpret old work.

## Pair a new installation

```yaml
gatewayConnection:
  mode: connected
  baseUrl: https://gateway.example.com
  clientId: ""
  allowPersonalContext: false
  keySource: persistentFile
  existingSecret: ""
  caBundleConfigMap: ""
```

1. Supply the chart's normal database, storage, Temporal, sandbox and public-URL configuration. Remove `LITELLM_API_KEY`; do not supply a static `AGENT_MODEL`. The installer retains its protected setup-administrator password.
2. Sign in to Moyai with that setup password. Open **Connect LiteLLM → Show registration**. Copy the public bundle.
3. A Gateway administrator approves that bundle using the Gateway's connected-app client-registration API. Review the exact HTTPS callback, installation UUID, separate public keys, team ceiling and permitted scopes. Shared Gateway environment-admin login cannot issue personal user grants.
4. Set the returned `gatewayConnection.clientId` in the deployment. Use the normal coordinated configuration-change procedure: the client ID is part of the role compatibility contract. Restart the roles together.
5. Sign in as the Moyai setup administrator and click **Verify pairing**. A mismatched issuer, instance, installation, key or protocol contract is rejected.
6. Users choose **Login via LiteLLM Gateway**. LiteLLM handles its own named password or SSO login and team selection. Each login receives its own bounded grant. Users start as Moyai members; Gateway admin status never makes someone a Moyai admin.

With no authorized models, users can still open account/setup UI. A removed model requires another selection; there is no shared-key fallback. **Gateway access → Refresh access** refreshes discovery. **Switch Gateway team** starts a new grant for the same person and revokes the replaced login. Existing queued work and approvals retain their original grant.

The Gateway's HTTP interfaces are pinned in `litellm/proxy/auth/connected_app_v1.schema.json`; Moyai validates their v1 metadata in `connected_apps/contracts.py`. Request a matching reviewed Gateway revision, not an invented minimum release number.

## Keys, tokens and networking

- Two ES256 keys serve distinct purposes: OAuth client authentication (`private_key_jwt`) and DPoP request proofs. The broker is their only application-level consumer.
- Default keys live under the installation's `/data/gateway/keys.json`, with directory `0700` and file `0600`. Missing, corrupt, linked or mismatched keys fail startup; runtime never silently creates replacements.
- An `existingSecret` must contain `keys.json`. The chart copies the explicitly provisioned projected Secret into a private in-memory volume and makes it readable only by the application UID. Moyai creates no Kubernetes Secret and requests no extra cluster RBAC.
- A private CA ConfigMap must contain `ca.crt`. TLS verification stays enabled. The transport pins DNS resolution while preserving the canonical Host/SNI and DPoP target. Redirects, environment HTTP proxies and automatic HTTP retries are disabled.
- Access/refresh tokens are encrypted in the native database and resolved by the broker. Browser cookies and Temporal payloads contain safe references, never Gateway credentials. The trusted application roles share installation state; this is not isolation against a compromised application pod. Sandboxes receive no Gateway token or keystore.
- A login lasts at most 12 hours; access tokens at most 10 minutes. Refresh is demand-driven, serialized across brokers, nonrotating and cannot extend the original deadline. Team context is independent of access-token rotation.
- Logout commits the local session tombstone and remote-revocation outbox together. Remote failure cannot restore local access. The broker retries pending revocations; an expired grant can be erased locally.
- Each new protected HTTP operation validates the original grant with the Gateway before reading local history, files or settings. Gateway revocation or an identity/context mismatch ends the local login. A Gateway outage denies the operation without erasing a valid login; local logout remains available.
- Read-only resource requests retry an explicit DPoP nonce challenge at most once, and only with the Gateway's pre-dispatch denial marker. Paid and mutating requests do not retry automatically. A lost result remains unconfirmed in the existing execution/effect ledger.

Set private keys only in protected files or the provisioned Secret. Never put them in Helm values or a ConfigMap. The chart rejects credential inputs in `config`, and chart-owned connection settings override exact duplicates; conflicting aliases are rejected. A shared model API key in a runtime Secret is rejected at startup rather than ignored.

## External Secret and rotation

Prepare an external keystore on an authorized secure operator host. This command prints **only** its public registration bundle; the private material stays in the named new file:

```sh
python -m moyai.connected_apps.manage_keys \
  --redirect-uri https://moyai.example.com/auth/litellm/callback \
  create --file /private/moyai/gateway/keys.json
```

Provision that file with your existing Secret-management workflow. Set `keySource: existingSecret` and `existingSecret` to its name. Include any Moyai base path in the callback. The installer records the Secret's installation UUID.

To stage a replacement without overwriting the active keys:

```sh
python -m moyai.connected_apps.manage_keys \
  --redirect-uri https://moyai.example.com/auth/litellm/callback \
  prepare-rotation --source /private/moyai/gateway/keys.json \
  --output /private/moyai/gateway/next.json --kind client-auth
```

For client-auth rotation, enroll the candidate public key at the Gateway, use its at-most-one-hour overlap, then drain/restart Moyai with the candidate keystore and verify pairing as the setup administrator. Retire the old Gateway key after verification. Existing DPoP grants remain valid.

For `--kind dpop`, drain new execution first. The Gateway replacement must invalidate old-key codes and grants before acknowledgement. Replace the protected file or Secret and restart the roles together. **Verify pairing** updates the pinned thumbprint and revokes all old Moyai login sessions and encrypted credentials in one local transaction. Everyone signs in again. Do not use an old Gateway login to perform the final verification; use the setup administrator.

Back up the installation receipt, keystore, encryption keys and database together. A true restore preserves installation identity. A clone requires a new identity and separate pairing. After a security-state rollback, disable/revoke the Gateway client before reopening; then approve replacement keys and reauthorize. Never restore old grant state into a serving installation.

## Permissions and failure handling

Gateway authorization is authoritative at dispatch. Moyai's local restrictions and approvals can further restrict actions. Catalog visibility is not an authorization snapshot. User/team incarnations, the fixed selected team and the original grant bind each execution. History search, conversation access, memory namespaces and workspaces are partitioned by that immutable context.

MCP REST definitions retain server identity, schema and read-only annotations. Potential writes require approval and a one-time dispatch reservation. Missing vendor OAuth consent is reported as unavailable access; Moyai does not collect a substitute Gateway key. Skills use explicit `/litellm:name` invocation, bounded ZIP validation and metadata consistency checks; retained skills are reauthorized before the next turn. Agent cards are read through fixed Gateway routes and reduced to names/descriptions/skills; returned URLs or auth instructions are never followed. Agent messaging supports only `message/send`; an asynchronous task is reported as submitted, with no polling or cancellation promise.

Gateway denial, unavailable policy, expired login and ambiguous external results stay distinct. An expired login requires sign-in. Resource denial never triggers another credential path. Missing streamed cost is unknown; connected requests never use shared-key spend-log recovery.

Callback query access logging is disabled in the bundled ingress and connected Uvicorn entrypoint. Configure any external ingress to redact the callback query too. Trace exports remove raw HTTP URLs and auth headers. Never log authorization codes, assertions, proofs, tokens or private key records.

## Qualification and rollback

Unit tests, chart renders and static checks are necessary, but do not establish live-provider or whole-app behavior. Qualify the exact Moyai/Gateway revisions, supported Rust topology, real named SSO/password login, real provider/MCP/agent calls, two replicas, primary failures/replay, permission changes, registry staleness, Temporal replay, before/after UI, rotation/restore and the stated load envelope. Keep unpassed gates explicit in the PR evidence.

An unfinished Gateway may advertise `qualification: true` only for its local test mode. Moyai rejects it by default. Local verification must explicitly set `MOYAI_GATEWAY_CONNECTION_QUALIFICATION=local` with both the Moyai public URL and Gateway URL using `localhost`, `127.0.0.1` or `::1`. This setting does not enable unimplemented Gateway operations or bypass authorization.

To roll back, disable the Gateway client/capability, revoke its grants, stop new work and drain the application. Keep additive tables and revocation evidence. Roll back only to a schema-compatible image after retiring every incompatible role. Never route connected credentials to an older permissive server.

Protocol references: RFC 9449 (DPoP), RFC 9700 (OAuth security), RFC 7523 as updated by RFC 10070 (client JWT with sole issuer audience and explicit client-authentication type), RFC 7636 (PKCE), RFC 9207 (issuer response) and RFC 8707 (resource indicators). Optional mesh mTLS protects the transport; RFC 8705 certificate-bound tokens are outside this implementation.
