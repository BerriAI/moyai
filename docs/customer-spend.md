# Customer spend attribution

Under **Settings → Administration → Admin settings**, a workspace administrator
can choose **Shared chat ownership** under **Spend attribution and tool access**.

- **Session creator owned** charges each message to the creator. Contributors in
  shared web chats use the creator’s eligible connections. The creator reviews
  connected tool calls that require approval.
- **User specific** charges each message to its sender and runs connected tools
  with that sender’s access. Any contributor who can use the same tool on the
  same connection can approve or decline the call. A viewer cannot review it.

The setting applies to new messages. Existing billing-only settings retain their
original behavior until an admin selects and saves shared chat ownership. An
unconfigured workspace bills each message to its sender, in a chat and to a bot
someone else created; choose **Session creator owned** to have a bot's creator
pay for everyone's messages to it. Bot and Slack billing follows the selected mode. Where people sign in
through LiteLLM Gateway, whoever started a thread or a shared chat pays for
another person's message, and in a shared chat lends them tools, only while
Moyai holds a gateway sign-in of theirs that the gateway has not refused;
otherwise each new message is its sender's. A bot's creator likewise stops
paying for other people's messages while the gateway refuses to renew their
sign-in. Bot resources, Slack account permissions and scheduled bot work retain
their existing policies.

In shared web chats (including invite-only chats), participants see the results
of tools used in the conversation. Eligible connections include workspace
connections and the selected owner’s remote MCP connections. Provider accounts
restricted to private conversations retain that restriction. Turning off an
account or revoking access stops further authorized use. Approval continuations
and delegated model calls keep the original payer. The
broker applies the payer to usage records, LiteLLM attribution, and any inference
credential obtained through Gateway sign-in. A revoked grant stops dispatch.
Historical costs keep their recorded attribution.

The server overwrites caller-supplied customer attribution after admission.
When a customer organization alias is configured, it sends only the two customer
portal headers: `x-litellm-customer-org-alias` and `x-litellm-customer-member-id`.
The legacy `x-litellm-customer-id` header is removed, including caller-supplied
values. Without an organization alias, it sends `x-litellm-customer-id` for
LiteLLM's end-user spend tracking instead.

To populate LiteLLM's customer portal:

1. Create a customer organization in the same gateway and select its default
   budget profile. For attribution only, leave every limit unset. Do not use a
   zero-dollar budget: that can deny requests. If the dashboard requires a limit,
   the management API supports an uncapped profile:

   ```json
   {
     "customer_org_id": "moyai",
     "alias": "moyai",
     "default_budgets": [{"name": "attribution-only"}],
     "default_budget_template": "attribution-only"
   }
   ```

   Send this to `POST /management/v1/customer_organizations` using a gateway
   administrator credential. Keep that credential outside Moyai.

2. Set `MOYAI_CUSTOMER_ORG_ALIAS=moyai` alongside the matching `LITELLM_API_BASE`
   and inference-only `LITELLM_API_KEY`. Keep these settings consistent across
   deployment roles. Changing gateways requires updating the URL and key together
   and checking that the configured model names exist there.

3. Roll out the configuration and send a real request from each of two accounts.
   Moyai sends `x-litellm-customer-org-alias: moyai` and, for an account with
   email `alice@example.com`, `x-litellm-customer-member-id: moyai:alice@example.com`.
   LiteLLM creates members under the organization's default team.
   Check that each member's spend is
   separate and that their total rolls up to the organization after accounting
   finishes.

Leave the alias empty to disable customer-portal grouping while retaining
end-user attribution. The organization must exist before enabling its alias;
unknown organizations or missing default profiles can cause gateway admission
failures. Existing gateway/key limits still apply. These headers affect future
requests and do not backfill historical usage.
