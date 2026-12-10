"""Native app adapters. Credentials stay in this process, outside agent sandboxes."""
import asyncio
import html
import json
import math
import re
import time
from urllib.parse import urlencode

import httpx
from pydantic import Field

from . import (
    gmail_tools,
    google_calendar_changes,
    google_calendar_tools,
    slack_tools,
)
from .connector_errors import ConnectorError
from .connector_schemas import Args, CursorPage
from .db import Store, database, now
from .github import TOOLS as GITHUB_TOOLS
from .github import GitHub
from .github_coding import READS as GITHUB_CODING_READS
from .gitlab import GitLab
from .oidc_identity import PEOPLE
from .personal_slack import PersonalSlack
from .slack_apps import slack_provider
from .slack_origin import metadata as slack_metadata


class Search(Args):
    query: str = Field(min_length=1)


class SlackSearch(Search):
    page: int = Field(default=1, ge=1)
    page_size: int = Field(default=50, ge=1, le=100)


def slack_search_query(query: str) -> str:
    """Use Slack's channel mention syntax for bare channel-ID filters.

    Preserve quoted search text, including an unfinished quote, and leave all
    other filters intact. No channel lookup or broader retry is needed.
    """
    return re.sub(
        r'"(?:\\.|[^"\\])*(?:"|$)|(?<!\S)(-?in:)#?([CG][A-Z0-9]{7,30})(?=\s|$)',
        lambda match: f'{match[1]}<#{match[2]}>' if match[1] else match[0],
        query,
    )


class SlackChannel(CursorPage):
    channel: str = Field(pattern=r"^[CDG][A-Z0-9]{7,30}$")
    as_bot: bool = Field(default=False, description="Use true to verify a DM sent by slack_send. Reads the bot's conversation instead of the shared search account's conversation.")


class SlackThread(SlackChannel):
    thread_ts: str = Field(pattern=r"^\d{10,16}\.\d{1,9}$")


class SlackSend(Args):
    channel: str = Field(pattern=r"^(?:me|[CDGUW][A-Z0-9]{7,30})$", description="Use 'me' to DM the authenticated requester (the owner in an automation run), resolved through their verified Slack/Google account. Otherwise use a channel/conversation or Slack user ID. Do not reuse another person's DM ID.")
    text: str = Field(min_length=1, description="Message body only. The server adds the requesting person's name as 'Name: message'. Long bodies continue in replies at Slack's per-message limit; receipts identify each part.")


TOOLS = {
    **gmail_tools.TOOLS,
    **google_calendar_tools.TOOLS,
    **google_calendar_changes.TOOLS,
    **GITHUB_TOOLS,
    **slack_tools.TOOLS,
    "slack_search": ("slack", False, SlackSearch, "Search Slack messages visible to the connected account. Use in:channel-name or in:<#CHANNEL_ID>; bare in:CHANNEL_ID is normalized. Follow next_arguments through all available pages; Slack's own search coverage applies."),
    "slack_channel": ("slack", False, SlackChannel, "Read accessible channel history with cursor pagination. Replies require slack_thread. Use as_bot=true for the installed bot's own DM history. Follow next_arguments; coverage describes this collection, not a complete workspace mirror."),
    "slack_thread": ("slack", False, SlackThread, "Read a Slack thread with full cursor pagination. Follow next_arguments. To verify a bot DM sent with slack_send, use as_bot=true and the returned channel and ts as thread_ts."),
    "slack_me": ("slack", False, Args, "Resolve the authenticated requester's verified Slack user ID, workspace, work email and name. Use when asked who the current user is or for their Slack recipient ID, including the owner of an automation run. No email or user ID argument is needed. Never infer the requester from the shared connection owner or a triggering message."),
    "slack_send": ("slack", True, SlackSend, "Send a Slack message as the Moyai app, prefixed with the current requester's name. For 'DM me' use channel='me'; the server resolves the requester's verified account and opens the bot's DM. Save channel='me' in automations that notify their owner. For an explicitly named other recipient, pass their Slack user ID. Requires the installed bot; never falls back to a user token. No administrator approval step is required."),
}

# Explicit broker-request replay contract, separate from connection write policy.
# Metadata/identity caches may refresh; no action or context selection is replayed.
# github_checkout here only resolves metadata, before the sandbox changes files.
RETRY_SAFE_READS = frozenset({
    *gmail_tools.READS, *google_calendar_tools.READS, *slack_tools.READS,
    *GITHUB_CODING_READS,
    'github_rulesets', 'github_ruleset', 'github_repositories', 'github_repository',
    'github_checkout', 'github_pull_request', 'github_pull_request_comments',
    'github_ci_checks', 'github_workflow_runs', 'github_workflow_jobs', 'github_job_logs',
    'slack_search', 'slack_thread', 'slack_channel', 'slack_me',
})


def paged(data, arguments, *, scope, has_more, cursor=None, page=None):
    """Preserve provider payloads and make collection coverage actionable."""
    next_arguments = None
    if has_more and cursor and cursor != arguments.get('cursor'):
        next_arguments = {**arguments, 'cursor': cursor}
    elif has_more and page is not None and page > arguments.get('page', 0):
        next_arguments = {**arguments, 'page': page}
    warning = ''
    if has_more is None:
        warning = 'The provider did not report pagination coverage.'
    elif has_more and not next_arguments:
        warning = 'The provider reported more items without a usable continuation. Coverage is incomplete.'
    return {**data, 'next_arguments': next_arguments,
            'coverage': {'scope': scope, 'has_more': has_more, 'warning': warning,
                         'consistency': 'live provider pages; concurrent changes may affect enumeration'}}


class Connectors:
    def __init__(self, store: Store, security, settings):
        self.store, self.security, self.settings = store, security, settings
        self.locks = {provider: asyncio.Lock() for provider in ("slack", "slack_dot", "github", "gitlab")}
        self.github = GitHub(store, security, settings, self)
        self.gitlab = GitLab(store, security, settings, self)
        self.slack_identities = None
        self.personal_slack = PersonalSlack(store, security, settings, self)

    def check_execution(self, run):
        if not run:
            return
        fresh = self.store.run(run['id'])
        if (not fresh or fresh['deleted_at'] or fresh['deletion_requested_at']
                or fresh['status'] not in {'running', 'reconnecting', 'awaiting_approval'}
                or any(fresh[key] != run[key] for key in ('token_hash', 'active_user_id', 'active_message_id'))):
            raise ConnectorError('The executing session changed. No further action was sent.',
                                 code='execution_changed', dispatched=False)

    def connection_revision(self, provider):
        rows = self.store.rows('SELECT encrypted FROM connections WHERE provider=?', (provider,))
        return rows[0]['encrypted'] if rows else None

    def guard(self, name, run, revision):
        """Recheck after preflight awaits and immediately before external actions."""
        self.check_execution(run)
        provider = TOOLS[name][0]
        fresh = self.store.run(run['id']) if run else None
        if (not self.allowed(name) or self.connection_revision(provider) != revision
                or (fresh and provider not in fresh['plugins'])):
            raise ConnectorError('The connection or session selection changed. No further action was sent.',
                                 code='access_changed', dispatched=False)

    def configured_oauth(self, provider):
        if provider == 'github':
            return True
        if provider == 'gitlab':
            return False
        return bool(getattr(self.settings, f"{provider}_client_id") and getattr(self.settings, f"{provider}_client_secret"))

    def list(self):
        connected = {row["provider"]: row for row in self.store.rows("SELECT * FROM connections")}
        result = []
        for provider in ("slack", "github", "gitlab"):
            row = connected.get(provider, {})
            credentials = json.loads(self.security.decrypt(row["encrypted"])) if row else {}
            identity = 'Organization GitLab token · selected projects'
            if provider == 'slack':
                identity = 'Moyai bot sends · shared user reads' if credentials.get('bot', {}).get('access_token') else 'Shared user reads · bot required to send'
            if provider == 'github':
                identity = 'Organization GitHub App'
            result.append({"id": provider, "connected": bool(row), "scope": "organization",
                           "oauth_configured": self.configured_oauth(provider),
                           "label": row.get("label", ""), "updated_at": row.get("updated_at"),
                           "identity": identity if row else "Not connected", **self.policy(provider),
                           **({'repositories': self.github.repository_options(), 'app_registered': bool(self.github.app_config())} if provider == 'github' else {}),
                           **({'repositories': self.gitlab.repository_options(),
                               'base_url': credentials.get('base_url', 'https://gitlab.com')} if provider == 'gitlab' else {}),
                           "tools": [{"name": name, "write": spec[1], "requires_approval": False, "description": spec[3]}
                                     for name, spec in TOOLS.items() if spec[0] == provider]})
        return result

    def policy(self, provider, *, connection=None):
        rows = self.store.rows("SELECT enabled,read_only,checked_at,check_status FROM connection_policies WHERE provider=?", (provider,), connection=connection)
        row = rows[0] if rows else {"enabled": True, "read_only": False, "checked_at": None, "check_status": None}
        return {**row, "enabled": bool(row["enabled"]), "read_only": bool(row["read_only"])}

    def allowed(self, name, run=None, *, as_bot=False):
        provider, write, _, _ = TOOLS[name]
        policy = self.policy(provider)
        if run is not None and not as_bot and name in {'slack_search', 'slack_thread', 'slack_channel'}:
            try:
                owner = self.personal_slack.selected_owner(run)
                if self.personal_slack.configured(owner):
                    self.personal_slack.eligible(run, owner)
                    return policy['enabled'] and ('plugins' not in run or 'slack' in run['plugins'])
            except ConnectorError:
                return False
        return self.organization_allowed(name, policy=policy)

    def organization_allowed(self, name, *, connection=None, policy=None):
        """Organization catalog policy, without personal-account selection."""
        if name in google_calendar_changes.TOOLS:
            return False
        provider, write, _, _ = TOOLS[name]
        policy = policy if policy is not None else self.policy(provider, connection=connection)
        return policy["enabled"] and (not write or not policy["read_only"]) and bool(
            self.store.rows("SELECT provider FROM connections WHERE provider=?", (provider,), connection=connection))

    def enabled_providers(self, *, connection=None):
        """Admission needs provider state, not decrypted UI metadata."""
        return {row['provider'] for row in self.store.rows(
            """SELECT c.provider FROM connections c LEFT JOIN connection_policies p ON p.provider=c.provider
                WHERE c.provider IN ('slack','github','gitlab') AND coalesce(p.enabled,1)=1""",
            connection=connection)}

    def audit(self, provider, action):
        self.store.execute("INSERT INTO connection_audit(provider,action,actor,created_at) VALUES(?,?,?,?)",
                           (provider, action, "Organization admin", now()))

    def expire_approvals(self, provider):
        names = [name for name, spec in TOOLS.items() if spec[0] == provider and spec[1]]
        with self.store.connect() as conn:
            for name in names:
                conn.execute("UPDATE approvals SET status='expired' WHERE tool=? AND status IN ('pending','approved')", (name,))
            conn.execute("UPDATE runs SET status='running' WHERE status='awaiting_approval' AND NOT EXISTS(SELECT 1 FROM approvals WHERE run_id=runs.id AND status='pending')")

    def record_check(self, provider, status):
        self.store.execute("INSERT INTO connection_policies(provider,checked_at,check_status) VALUES(?,?,?) ON CONFLICT(provider) DO UPDATE SET checked_at=excluded.checked_at,check_status=excluded.check_status",
                           (provider, now(), status))

    def save(self, provider, credentials, label):
        from .connection_authority import new_credentials
        self.store.execute("INSERT INTO connections VALUES(?,?,?,?) ON CONFLICT(provider) DO UPDATE SET encrypted=excluded.encrypted,label=excluded.label,updated_at=excluded.updated_at",
                           (provider, self.security.encrypt(json.dumps(new_credentials(credentials))), label, now()))

    async def credentials(self, provider):
        from .connection_authority import refresh_connection
        async with self.locks[provider]:
            rows = await database(self.store.rows, "SELECT * FROM connections WHERE provider=?", (provider,))
            if not rows:
                raise ConnectorError(f"Connect {provider.title()} in Admin settings first.", dispatched=False)
            credentials = json.loads(self.security.decrypt(rows[0]["encrypted"]))
            if credentials.get("expires_at", 0) and credentials["expires_at"] < time.time() + 90:
                if provider == "slack":
                    from .slack_token_refresh import refresh_slack_token
                    return await database(refresh_slack_token, self, rows[0])
                if not credentials.get("refresh_token"):
                    raise ConnectorError(f"The {provider.title()} connection expired. Reconnect it.", dispatched=False)
                fresh = await self.exchange(provider, refresh_token=credentials["refresh_token"])
                return await database(
                    refresh_connection, self.store, self.security, provider, rows[0], fresh)
            return credentials

    def slack_installation(self, *, connection=None, app="dev"):
        rows = self.store.rows("SELECT encrypted FROM connections WHERE provider=?", (slack_provider(app),), connection=connection)
        if not rows:
            return {}
        credentials = json.loads(self.security.decrypt(rows[0]["encrypted"]))
        bot = credentials.get("bot", {})
        return {"installed": bool(bot.get("access_token")), "team_id": bot.get("team", {}).get("id"),
                "user_id": bot.get("bot_user_id"), "bot_id": bot.get("bot_id"), "app_id": bot.get("app_id"), "scopes": bot.get("scope", "").split(",")}

    async def slack_bot_token(self, *, app="dev"):
        provider = slack_provider(app)
        async with self.locks[provider]:
            rows = await database(self.store.rows, "SELECT * FROM connections WHERE provider=?", (provider,))
            credentials = json.loads(self.security.decrypt(rows[0]["encrypted"])) if rows else {}
            bot = credentials.get("bot", {})
            if not bot.get("access_token"):
                raise ConnectorError("Reconnect Slack to install the workspace bot.", dispatched=False)
            if bot.get("expires_at", 0) and bot["expires_at"] < time.time() + 90:
                from .slack_token_refresh import refresh_slack_token
                credentials = await database(refresh_slack_token, self, rows[0], bot=True, provider=provider)
                bot = credentials["bot"]
            return bot["access_token"]

    async def request(self, method, url, *, allowed_errors=(), response_headers=None, **kwargs):
        dispatched = False
        try:
            async with httpx.AsyncClient(timeout=30) as client:
                dispatched = True
                response = await client.request(method, url, **kwargs)
                if response.status_code >= 400:
                    retry_after = response.headers.get('retry-after', '')
                    raise ConnectorError(f"App request failed ({response.status_code}). Check access, scopes, or rate limits.",
                        code='rate_limited' if response.status_code == 429 else 'access_denied' if response.status_code in {401, 403} else 'provider_http_error',
                        dispatched=True, rejected=400 <= response.status_code < 500,
                        status_code=response.status_code, retryable=response.status_code == 429 or response.status_code >= 500,
                        retry_after=float(retry_after) if retry_after.replace('.', '', 1).isdigit() else None)
                data = response.json()
                if not isinstance(data, dict):
                    raise ValueError('Expected a provider object.')
                if data.get("ok") is False and data.get("error") not in allowed_errors:
                    # Slack error codes are identifiers, never arbitrary body text.
                    code = data.get('error', '')
                    code = code if isinstance(code, str) and re.fullmatch(r'[a-z_]+', code) else 'provider_rejected'
                    raise ConnectorError("The app rejected this operation. Check the connection and its permissions.", code=code, dispatched=True, rejected=True)
                if data.get('errors'):
                    raise ConnectorError('The app returned GraphQL errors. Read the destination to verify any mutation.',
                                         code='graphql_errors', dispatched=True)
                if response_headers is not None:
                    response_headers.update(response.headers)
                return data
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout) as exc:
            raise ConnectorError('Could not connect to the app. No request was sent.',
                                 code='connection_unavailable', dispatched=False, retryable=True) from exc
        except (httpx.HTTPError, ValueError) as exc:
            raise ConnectorError('The app response was not received or could not be decoded.',
                                 code='response_unavailable', dispatched=dispatched, retryable=True) from exc

    async def verify(self, provider, credentials):
        if provider in {"gmail", "google_calendar"}:
            if not credentials.get("subject") or not credentials.get("label"):
                raise ConnectorError("Google did not verify this account.", dispatched=False)
            return credentials["label"]
        if provider == 'github':
            if credentials.get("kind") == "oauth_user":
                user = await self.github.request("GET", "/user", token=credentials["access_token"])
                if not user.get("id") or not user.get("login"):
                    raise ConnectorError("GitHub did not confirm your account.", dispatched=False)
                return user["login"]
            return await self.github.verify(credentials)
        if provider == 'gitlab':
            if credentials.get("kind") == "oauth_user":
                user = await self.request("GET", self.settings.gitlab_oauth_base_url + "/api/v4/user",
                                          headers={"Authorization": f"Bearer {credentials['access_token']}"})
                if not user.get("id") or not user.get("username"):
                    raise ConnectorError("GitLab did not confirm your account.", dispatched=False)
                return user["username"]
            return await self.gitlab.verify(credentials)
        result = await self.request("POST", "https://slack.com/api/auth.test", headers={"Authorization": f"Bearer {credentials['access_token']}"})
        return result.get("team", "Slack workspace")

    async def call(self, name, arguments, *, run=None):
        if name in google_calendar_changes.TOOLS:
            raise ConnectorError("Meeting changes require the approved personal Calendar workflow.", dispatched=False)
        provider, _, schema, _ = TOOLS[name]
        args = schema.model_validate(arguments).model_dump()
        selection = None
        if name in {'slack_search', 'slack_thread', 'slack_channel'} and not args.get('as_bot'):
            selection = await self.personal_slack.select(run, name)
        if not self.allowed(name, run=run if selection else None):
            raise ConnectorError("This operation is disabled by your organization's connection policy.", dispatched=False)
        if name == 'slack_send':
            return await self.slack_send(args, run)
        if name in slack_tools.TOOLS:
            return await slack_tools.call(self, name, args, run)
        if name == 'slack_me':
            return await self.slack_identities.requester(run)
        if name in {'slack_thread', 'slack_channel'} and args['as_bot']:
            headers = {'Authorization': f'Bearer {await self.slack_bot_token()}'}
            if args['channel'].startswith('D') and 'im:history' not in self.slack_installation().get('scopes', []):
                raise ConnectorError('Reconnect Slack with the Moyai bot im:history permission to read its DMs.', dispatched=False)
        else:
            credentials = selection.credentials if selection else await self.credentials(provider)
            headers = {'Authorization': f"Bearer {credentials['access_token']}"}
        if not self.allowed(name, run=run if selection else None):
            raise ConnectorError("This operation is disabled by your organization's connection policy.", dispatched=False)
        if provider == "slack":
            endpoint, method, payload = {
                "slack_search": ("search.messages", "GET", {"query": slack_search_query(args.get("query", "")), "count": args.get('page_size'), 'page': args.get('page'), "highlight": False}),
                "slack_thread": ("conversations.replies", "GET", {"channel": args.get("channel"), "ts": args.get("thread_ts"), "limit": args.get('page_size')}),
                "slack_channel": ("conversations.history", "GET", {"channel": args.get("channel"), "limit": args.get('page_size')}),
            }[name]
            if args.get('cursor'):
                payload['cursor'] = args['cursor']
            try:
                data = await self.request(method, f"https://slack.com/api/{endpoint}", headers=headers, params=payload)
            except Exception:
                if selection and self.personal_slack.configured(selection.owner):
                    self.personal_slack.record_error(selection.owner, selection.revision)
                    raise ConnectorError('Personal Slack read failed. Retry or reconnect personal Slack in Settings > Personal Slack.') from None
                raise
            if selection:
                self.personal_slack.recheck(selection)
            elif not self.allowed(name):
                raise ConnectorError('The Slack connection is disabled.')
            if name == 'slack_search':
                messages = data.get('messages', {})
                paging = messages.get('paging', {})
                pages = paging.get('pages', messages.get('pagination', {}).get('page_count'))
                return paged(data, args, scope='search matches', has_more=args['page'] < pages if isinstance(pages, int) else None,
                             page=args['page'] + 1)
            return paged(data, args, scope='thread' if name == 'slack_thread' else 'channel roots',
                         has_more=data.get('has_more'), cursor=data.get('response_metadata', {}).get('next_cursor'))

    def slack_sender_name(self, run):
        # Only the broker supplies run context. Never accept a sender from tool
        # arguments or fall back to the connection owner in a shared chat.
        actor = (run or {}).get('active_user_id')
        if not actor and run and not run.get('chat_enabled'):
            actor = run.get('owner_id')
        rows = self.store.rows('SELECT name,email,kind FROM users WHERE id=?', (actor,)) if actor else []
        if not rows or rows[0]['kind'] not in (*PEOPLE, 'slack'):
            raise ConnectorError('Slack sends require an identified requester. Sign in as yourself or send from your Slack account.', dispatched=False)
        label = ' '.join((rows[0]['name'] or rows[0]['email']).split())
        if not label:
            raise ConnectorError('The Slack requester has no profile name. Reconnect your sign-in before sending.', dispatched=False)
        return html.escape(label, quote=False)

    async def slack_send(self, args, run, *, thread_ts=None, operation='slack_send', revision=None):
        text = f"{self.slack_sender_name(run)}: {args['text']}"
        installation = self.slack_installation()
        identity = await self.slack_identities.requester(run) if args['channel'] == 'me' else None
        # Sending must not load or refresh the shared search user's credential.
        # Slack DMs belong to their participants: resolve the recipient as the bot.
        headers = {'Authorization': f'Bearer {await self.slack_bot_token()}'}
        if revision is None:
            revision = self.connection_revision('slack')
        scopes = set(self.slack_installation().get('scopes', []))
        channel = identity['user_id'] if identity else args['channel']
        if identity:
            self.slack_identities.check_requester(run, installation)
        if 'chat:write' not in scopes:
            raise ConnectorError('Reconnect Slack with the Moyai bot chat:write permission to send messages.', dispatched=False)
        if not self.allowed('slack_send'):
            raise ConnectorError("This operation is disabled by your organization's connection policy.", dispatched=False)
        if channel.startswith(('U', 'W')):
            if 'im:write' not in scopes:
                raise ConnectorError('Reconnect Slack with the Moyai bot im:write permission to open DMs.', dispatched=False)
            result = await self.request('POST', 'https://slack.com/api/conversations.open',
                                        headers=headers, json={'users': channel})
            channel = (result.get('channel') or {}).get('id')
            if not isinstance(channel, str) or not re.fullmatch(r'D[A-Z0-9]{7,30}', channel):
                raise ConnectorError('Slack did not return a bot DM conversation. No message was sent.', dispatched=False)
        if identity:
            self.slack_identities.check_requester(run, installation)
            if await self.slack_identities.requester(run) != identity:
                raise ConnectorError('Your Slack recipient changed. Resolve your identity again before sending.', dispatched=False)
            self.slack_identities.check_requester(run, installation)
        if not self.allowed('slack_send'):
            raise ConnectorError("This operation is disabled by your organization's connection policy.", dispatched=False)
        parts = []
        for offset in range(0, len(text), 40000):  # Slack's text field limit.
            part = text[offset:offset+40000]
            payload = {'channel': channel, 'text': part, 'metadata': slack_metadata(self, channel, part),
                       'unfurl_links': False, 'unfurl_media': False}
            if thread_ts or parts:
                payload['thread_ts'] = thread_ts or parts[0]['ts']
            try:
                self.guard(operation, run, revision)
                if identity:
                    self.slack_identities.check_requester(run, installation)
                result = await self.request('POST', 'https://slack.com/api/chat.postMessage', headers=headers, json=payload)
                if not result.get('ts') or (thread_ts and (result.get('ok') is not True or result.get('channel') != channel)):
                    raise ConnectorError('Slack did not return the message receipt.', code='missing_receipt', dispatched=True)
            except ConnectorError as exc:
                return {**exc.receipt(write=True), 'acknowledged_messages': parts, 'completed_formatted_characters': offset,
                        'instruction': 'Earlier parts are acknowledged. Read the destination to verify the failed part before continuing; do not resend the full message.'}
            parts.append({'channel': result.get('channel', channel), 'ts': result['ts']})
        return {**result, 'channel': parts[0]['channel'], 'ts': parts[0]['ts'], 'parts': parts, 'complete': True}

    def oauth_client(self, provider, *, personal=False):
        """Select the registration used to obtain the requesting person's grant."""
        if provider in {"gmail", "google_calendar"} and personal:
            return self.settings.google_apps_client_id, self.settings.google_apps_client_secret
        if provider == "github" and personal:
            if self.settings.github_user_app_selected:
                return self.settings.github_user_app_client_id, self.settings.github_user_app_client_secret
            return self.settings.github_oauth_client_id, self.settings.github_oauth_client_secret
        if provider == "gitlab":
            return self.settings.gitlab_oauth_client_id, self.settings.gitlab_oauth_client_secret
        if provider == "github":
            app = self.github.app_config()
            if app.get("client_id") and app.get("client_secret"):
                return app["client_id"], app["client_secret"]
        return getattr(self.settings, f"{provider}_client_id"), getattr(self.settings, f"{provider}_client_secret")

    def authorization_url(self, provider, state, *, code_challenge=None, personal=False):
        client_id, _ = self.oauth_client(provider, personal=personal)
        params = {"client_id": client_id, "redirect_uri": self.redirect_uri(provider), "state": state, "response_type": "code"}
        if provider == "github":
            base = "https://github.com/login/oauth/authorize"
            if personal and not self.settings.github_user_app_selected:
                params["scope"] = "repo read:org"
        elif provider == "gitlab":
            base = self.settings.gitlab_oauth_base_url + "/oauth/authorize"
            # The account's name, git over HTTPS (reading and pushing), and GitLab's own hosted tools.
            params["scope"] = "read_user write_repository mcp"
        elif provider == "slack":
            params.update(user_scope="search:read,channels:history,groups:history,im:history,mpim:history")
            if self.settings.slack_bot_enabled:
                params["scope"] = "app_mentions:read,chat:write,chat:write.customize,im:write,im:history,reactions:read,reactions:write,assistant:write,files:write,files:read"
                if self.settings.slack_identity_linking_enabled:
                    params["scope"] += ",users:read,users:read.email"
                if self.settings.slack_thread_chat_enabled:
                    params["scope"] += ",channels:history,groups:history,channels:read,groups:read"
            base = "https://slack.com/oauth/v2/authorize"
        elif provider == "slack_dot":
            params["scope"] = "chat:write,im:write,im:history,users:read,users:read.email,files:read,files:write"
            base = "https://slack.com/oauth/v2/authorize"
        if code_challenge and provider in ("github", "gitlab"):
            params.update(code_challenge=code_challenge, code_challenge_method="S256")
        return base + "?" + urlencode(params)

    def redirect_uri(self, provider):
        path = "slack-dot" if provider == "slack_dot" else provider
        return f"{self.settings.public_url.rstrip('/')}/oauth/{path}/callback"

    async def exchange(self, provider, *, code=None, refresh_token=None, code_verifier=None, personal=False, calendar_event_writes=False):
        if provider in {"gmail", "google_calendar"} and personal:
            from .google_apps import exchange
            return await exchange(
                self, provider, code=code, refresh_token=refresh_token, code_verifier=code_verifier,
                calendar_event_writes=calendar_event_writes,
            )
        client_id, client_secret = self.oauth_client(provider, personal=personal)
        payload = {"grant_type": "refresh_token" if refresh_token else "authorization_code"}
        if refresh_token:
            payload["refresh_token"] = refresh_token
        else:
            payload.update(code=code, redirect_uri=self.redirect_uri(provider))
            if code_verifier and provider in ("github", "gitlab"):
                payload["code_verifier"] = code_verifier
        payload.update(client_id=client_id, client_secret=client_secret)
        if provider == "github":
            result = await self.request("POST", "https://github.com/login/oauth/access_token",
                                        headers={"Accept": "application/json"}, data=payload)
        elif provider == "gitlab":
            # GitLab is sent the callback with a renewal too.
            result = await self.request("POST", self.settings.gitlab_oauth_base_url + "/oauth/token",
                                        data={**payload, "redirect_uri": self.redirect_uri(provider)})
        else:
            result = await self.request("POST", "https://slack.com/api/oauth.v2.access", data=payload)
        if provider == "slack_dot" and not refresh_token:
            if (not result.get("access_token") or result.get("token_type") != "bot"
                    or not result.get("app_id") or not result.get("bot_user_id") or not (result.get("team") or {}).get("id")):
                raise ConnectorError("Slack did not return a Dot bot installation.", dispatched=False)
            bot = {key: result[key] for key in ("access_token", "refresh_token", "expires_in", "bot_user_id", "app_id", "bot_id", "team", "scope") if key in result}
            if bot.get("expires_in"):
                bot["expires_at"] = time.time() + bot["expires_in"]
            return {"bot": bot, "kind": "oauth"}
        if provider == "slack" and result.get("authed_user"):
            # Preserve the workspace bot independently from the user token used
            # by Slack search. User-token refresh must not erase the bot grant.
            user = result["authed_user"]
            if result.get("access_token"):
                user["bot"] = {key: result[key] for key in ("access_token", "refresh_token", "expires_in", "bot_user_id", "app_id", "bot_id", "team", "scope") if key in result}
                if user["bot"].get("expires_in"):
                    user["bot"]["expires_at"] = time.time() + user["bot"]["expires_in"]
            result = user
        if not result.get("access_token"):
            raise ConnectorError("The app did not return an access token. Reconnect with the required user scopes.", dispatched=False)
        if provider == "github" and personal:
            if self.settings.github_user_app_selected:
                # GitHub identifies App user access tokens with the ghu_ prefix.
                # The same OAuth endpoints also issue classic OAuth App tokens.
                if not isinstance(result["access_token"], str) or not result["access_token"].startswith("ghu_"):
                    raise ConnectorError("GitHub did not issue a GitHub App user access token.", dispatched=False)
            else:
                scopes = set(re.split(r"[\s,]+", result.get("scope", "")))
                # GitHub normalizes previously granted scopes to their superset.
                if "repo" not in scopes or not scopes.intersection({"read:org", "write:org", "admin:org"}):
                    raise ConnectorError("Approve repository and organization read access to connect GitHub.", dispatched=False)
        result["kind"] = "oauth_user" if provider in ("github", "gitlab") else "oauth"
        if "expires_in" in result:
            lifetime = result["expires_in"]
            if type(lifetime) not in (int, float) or not math.isfinite(lifetime) or lifetime <= 0:
                raise ConnectorError("The app returned an invalid token lifetime. Reconnect your account.", dispatched=False)
            result["expires_at"] = time.time() + lifetime
        return result
