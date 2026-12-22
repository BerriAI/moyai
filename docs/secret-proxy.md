# Keep secrets out of sandboxes

By default, a saved secret reaches the agent as its real value, so any code the agent runs can read it. With the secret proxy, the agent gets a placeholder. The real value is added after the request leaves the sandbox.

It is off by default. It covers personal secrets (**Settings → Secrets**) and 1Password fields.

## How it works

1. A turn starts. API keys and tokens arrive as placeholders in the usual `MOYAI_SECRET_<NAME>` variables.
2. The agent sends a placeholder in an HTTPS request header, such as `Authorization`.
3. The runner forwards that request to Moyai on the port sandboxes already use. Moyai hands it to [Iron Proxy](https://github.com/ironsh/iron-proxy).
4. Iron Proxy asks Moyai for the turn's secrets, swaps in the real value if the host is allowed, and sends the request on.
5. When the run ends, its placeholders stop working.

Requests to hosts that cannot need a secret go straight from the sandbox, still encrypted and under the sandbox's own egress rules. If a turn has a secret with no allowed hosts, all of its HTTPS traffic goes through Iron Proxy, which decrypts it to look for placeholders.

## Turn it on

Set this in your Moyai values:

```yaml
secretProxy:
  enabled: true
```

This one setting installs Iron Proxy, creates its keys and turns the feature on, so it cannot be on without the proxy. A Job creates the keys before the first install and keeps them in the `<release>-secret-proxy-keys` Secret. Upgrades reuse them. Uninstalling leaves the Secret in place.

To manage the keys yourself, for example if your cluster does not allow the chart to create a Role, make a Secret with `ca.crt`, `ca.key`, `signing.key`, `signing.pub` and `token`, and name it in `secretProxy.existingSecret`. [The script the Job runs](../charts/moyai/files/secret-proxy-keys.sh) shows the commands. After changing the keys, restart both the Moyai server and the proxy.

Moyai needs a private session secret of at least 32 characters, and does not start without one while this is on. Your sandbox image must be from this release or later.

Before you turn it on for everyone:

- **Give the proxy internet access.** Requests leave from the `<release>-secret-proxy` pods, not the sandbox. If your cluster restricts egress, allow those pods to reach the sites agents call. Use `secretProxy.nodeSelector`, `affinity`, `tolerations` and `podLabels` to place them.
- **Apply your egress rules to the proxy too.** Requests it sends are not covered by the sandbox's own rules.
- **Check `secretProxy.denyCidrs`.** It stops sandboxes from reaching internal services through the proxy. The default covers private ranges. Add any others you use.
- **Expect existing sandboxes to miss out.** Moyai never sends the real value of a protected secret to a sandbox that cannot use placeholders. A session whose sandbox started earlier goes without those secrets and says so. The same applies to a sandbox that sets its own `HTTPS_PROXY`.

## Which secrets are protected

| Type | What the agent gets |
| --- | --- |
| API key or token | A placeholder |
| Database login, SSH or private key, AWS key, website password, something else | The real value, because it is used inside the sandbox |

Moyai guesses the type from the name and value. Correct it in **Settings → Secrets**.

**Allowed hosts** limit where a token can be sent, such as `api.example.com` or `*.example.com`. A wildcard does not cover `example.com` itself. We recommend setting them. With none, the token works on any public site, so an agent that is tricked can still send it to the wrong one.

## 1Password

Hidden fields become placeholders, unless the item is a Login, Password, Server, Router, Database or SSH Key. Fields that 1Password does not hide, such as usernames, are returned as they are.

Set these on the item in 1Password. Agents cannot change them:

- **Limit where it can be used:** add a text field named `Allowed hosts`, such as `api.example.com, *.example.com`. If the list is not valid, the item cannot be used until it is fixed.
- **Use a placeholder anyway:** add the tag `moyai-placeholder`, for example on an API key saved as a Login.
- **Use the real value anyway:** add the tag `moyai-real-value`.

A rotated value can take a minute to reach a running turn.

## Limits

- Placeholders work only in HTTPS request headers. They do not work in URLs, request bodies, local signing, SSH or database connections.
- A tool that ignores `HTTPS_PROXY` sends the placeholder and is rejected. A tool with its own certificate list cannot connect to hosts that go through the proxy.
- An allowed host that repeats request headers in its response shows the agent the real value. Moyai hides personal secrets in the transcript when that happens, but not 1Password values.
- An agent can still use a token on an allowed host. Give keys narrow permissions.
- A program that stays connected to a site while the agent requests a 1Password field may need a few seconds, or a new connection, before the field works there.
- Restarting a Moyai or Iron Proxy pod drops the connections going through it.
