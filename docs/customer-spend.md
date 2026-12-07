# Customer spend attribution

Under **Settings → Administration → Admin settings**, a workspace administrator
can choose **Who pays for model usage?** Select **Message sender** to bill each
participant for their own messages, or **Session creator** to bill the person who
created the conversation. In bots, the creator is the bot creator. The choice
applies to newly accepted messages across existing and new conversations,
including Slack. Before the first choice, ordinary chats bill the sender and
bots bill their creator. Scheduled bot work continues to use its creator.

The requester retains their own permissions and connected accounts. Retries,
approval continuations and delegated model calls keep the original payer. The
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
