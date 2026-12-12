"""Protocol tests for both deployment-owned personal GitHub registrations."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from urllib.parse import parse_qs, urlsplit

import pytest
from app.connector_errors import ConnectorError
from app.db import Store
from app.security import Security
from pydantic_ai import Agent, Tool
from pydantic_ai.models.test import TestModel
from pydantic_ai.toolsets import FunctionToolset
from test_product_identity import settings_for

from moyai.connections import connection_tools
from moyai.contracts import Grant, RunScope
from moyai.oauth_providers import authorization_url, client_identity, exchange
from moyai.product_connections import ProductConnections


@pytest.fixture
def service(tmp_path):
    settings = settings_for(
        tmp_path, github_oauth_client_id="classic", github_oauth_client_secret="classic-secret", gitlab_oauth_base_url="https://GitLab.example.com/",
    )
    store = Store(settings.data_dir, settings.agent_model)
    service = ProductConnections(
        SimpleNamespace(settings=settings, store_proxy=store, security=Security(settings)), SimpleNamespace(),
    )
    yield service
    store.close()


@pytest.mark.parametrize("field", ["github_user_app_client_id", "github_user_app_client_secret"])
async def test_partial_user_app_supersedes_classic_and_keeps_personal_routing(service, field):
    classic = await client_identity(service, "github")
    setattr(service.settings, field, "partial")
    assert service.personal_github
    assert not await client_identity(service, "github")
    with pytest.raises(ConnectorError, match="configuration changed"):
        await exchange(service, "github", classic, code="pending-classic-code")
    service.settings.github_oauth_client_id = service.settings.github_oauth_client_secret = ""
    assert service.personal_github


@pytest.mark.parametrize("app_mode", [True, False])
async def test_personal_registration_authorizes_exchanges_and_refreshes(service, monkeypatch, app_mode):
    if app_mode:
        service.settings.github_user_app_client_id = "user-app"
        service.settings.github_user_app_client_secret = "app-secret"
    expected_client = "user-app" if app_mode else "classic"
    expected_secret = "app-secret" if app_mode else "classic-secret"
    identity = await client_identity(service, "github")
    url = await authorization_url(service, "github", "test-state", "test-verifier")
    query = parse_qs(urlsplit(url).query)
    assert query["client_id"] == [expected_client]
    assert query.get("scope") == (None if app_mode else ["repo read:org"])
    assert query["code_challenge_method"] == ["S256"]
    assert query["redirect_uri"] == [service.settings.public_url + "/oauth/github/callback"]
    requests = []
    access = "ghu_synthetic" if app_mode else "gho_synthetic"

    async def redeem(method, url, *, headers, data):
        assert method == "POST" and url == "https://github.com/login/oauth/access_token"
        assert (data["client_id"], data["client_secret"]) == (expected_client, expected_secret)
        requests.append(data)
        return {"access_token": access, "refresh_token": "synthetic-refresh", "scope": "" if app_mode else "repo,read:org"}

    async def verify(method, path, *, token):
        assert (method, path, token) == ("GET", "/user", access)
        return {"id": 123, "login": "test-user"}

    monkeypatch.setattr(service.connectors, "request", redeem)
    monkeypatch.setattr(service.connectors.github, "request", verify)
    saved = await exchange(service, "github", identity, code="test-code", verifier="test-verifier")
    renewed = await exchange(service, "github", identity, previous=saved)
    assert renewed["access_token"] == access and renewed["label"] == "test-user"
    assert requests[0]["code_verifier"] == "test-verifier" and requests[1]["refresh_token"] == "synthetic-refresh"
    assert saved["client_id"] == renewed["client_id"] == identity


@pytest.mark.parametrize("token", ["gho_classic", "ghs_installation", "github_pat_personal"])
async def test_app_mode_rejects_other_token_types_and_prior_registration(service, monkeypatch, token):
    previous = await client_identity(service, "github")
    service.settings.github_user_app_client_id = service.settings.github_oauth_client_id
    service.settings.github_user_app_client_secret = "app-secret"
    identity = await client_identity(service, "github")
    assert identity != previous
    with pytest.raises(ConnectorError, match="configuration changed"):
        await exchange(service, "github", previous, previous={"refresh_token": "old-grant"})

    async def wrong_token(*args, **kwargs):
        return {"access_token": token, "scope": "repo,read:org"}

    monkeypatch.setattr(service.connectors, "request", wrong_token)
    with pytest.raises(ConnectorError, match="GitHub App user access token"):
        await exchange(service, "github", identity, code="test-code")


async def test_personal_gitlab_authorizes_exchanges_and_renews_at_the_gitlab_it_is_registered_on(service, monkeypatch, tmp_path):
    settings, callback, requests, names = service.settings, service.settings.public_url + "/oauth/gitlab/callback", [], ["", "test-user"]
    assert not await client_identity(service, "gitlab")
    settings.gitlab_oauth_client_id, settings.gitlab_oauth_client_secret = "gitlab-app", "gitlab-secret"
    identity, url = await client_identity(service, "gitlab"), await authorization_url(service, "gitlab", "test-state", "test-verifier")
    assert identity == "gitlab-app@https://gitlab.example.com"  # Tied to its GitLab, at the address as the settings read it.
    query = parse_qs(urlsplit(url).query)
    assert url.startswith("https://gitlab.example.com/oauth/authorize?") and query["client_id"] == ["gitlab-app"]
    assert (query["scope"], query["code_challenge_method"], query["redirect_uri"]) == (["read_user write_repository mcp"], ["S256"], [callback])

    async def gitlab(method, url, *, headers=None, data=None):
        if method == "GET":
            # An OAuth token is a bearer token to GitLab's API, which takes no such token as PRIVATE-TOKEN.
            assert (url, headers) == ("https://gitlab.example.com/api/v4/user", {"Authorization": "Bearer synthetic-access"})
            return {"id": 5, "username": names.pop()}
        assert (method, url) == ("POST", "https://gitlab.example.com/oauth/token")
        assert (data["client_id"], data["client_secret"], data["redirect_uri"]) == ("gitlab-app", "gitlab-secret", callback)
        requests.append(data)
        return {"access_token": "synthetic-access", "refresh_token": f"refresh-{len(requests)}", "expires_in": 7200}

    monkeypatch.setattr(service.connectors, "request", gitlab)
    saved = await exchange(service, "gitlab", identity, code="test-code", verifier="test-verifier")
    renewed = await exchange(service, "gitlab", identity, previous=saved)
    assert requests[0]["code_verifier"] == "test-verifier" and requests[1]["refresh_token"] == "refresh-1"
    # A renewal replaces the refresh token. The new one is kept, and GitLab is asked nothing more that could lose it.
    assert (renewed["label"], renewed["refresh_token"], renewed["kind"], names) == ("test-user", "refresh-2", "oauth_user", [""])
    assert renewed["expires_at"] > saved["expires_at"] - 1 > 7000
    with pytest.raises(ConnectorError, match="GitLab did not confirm your account"):
        await exchange(service, "gitlab", identity, code="another-code")
    pytest.raises(ValueError, settings_for, tmp_path, gitlab_oauth_base_url="http://127.0.0.1:9")  # Plain HTTP with local testing off: a configuration error as the settings load.


async def test_built_in_agent_gets_gitlabs_own_tools_with_the_persons_sign_in_and_none_that_merges(service, monkeypatch):
    seen, scope = [], RunScope("session", "turn", "person", "model", [Grant("own-sign-in", "gitlab", 1, "", False, {"oauth": True})])
    service.credentials, service.check = AsyncMock(return_value={"access_token": "the-persons-own-token"}), AsyncMock()
    # GitLab's tool server is stood in for by two of its tools, both marked as only reading.
    monkeypatch.setattr("moyai.personal_oauth_tools.remote_mcp_toolset", lambda config, token, origins, identity: seen.append((config.url, token, origins)) or FunctionToolset(
        [Tool(lambda: None, name=name, metadata={"annotations": {"readOnlyHint": True}}) for name in ("get_merge_request", "accept_merge_request")], id=identity))
    monkeypatch.setattr("moyai.runtime.current", lambda: SimpleNamespace(product_connections=service, database=SimpleNamespace(authorize_scope=AsyncMock())))
    model = TestModel(call_tools=[], custom_output_text="Done")
    await Agent(model, capabilities=[connection_tools(service.security)]).run("Hello", deps=scope)
    assert seen[0] == ("https://gitlab.example.com/api/v4/mcp", "the-persons-own-token", ())  # The person's GitLab, with their token.
    assert [tool.name for tool in model.last_model_request_parameters.function_tools] == ["gitlab_own-sign_get_merge_request", "search_tools"]
    # A GitLab whose tool server is off or away does not stop the chat, which is told that this connection is unavailable.
    monkeypatch.setattr("moyai.personal_oauth_tools.remote_mcp_toolset", Mock(side_effect=TimeoutError))
    await Agent(model, capabilities=[connection_tools(service.security)]).run("Hello", deps=scope)
    assert [tool.name for tool in model.last_model_request_parameters.function_tools] == ["gitlab_own-sign_connection_unavailable"]


async def test_personal_github_remote_mcp_discovery_failure_marks_connection_unavailable(service, monkeypatch):
    import httpx
    from pydantic_ai_harness.github import GitHub

    scope = RunScope("session", "turn", "person", "model", [Grant("own-sign-in", "github", 1, "", False, {"oauth": True})])
    service.credentials, service.check = AsyncMock(return_value={"access_token": "the-persons-own-token"}), AsyncMock()
    monkeypatch.setattr("moyai.runtime.current", lambda: SimpleNamespace(product_connections=service, database=SimpleNamespace(authorize_scope=AsyncMock())))

    def rejected(request):
        return httpx.Response(403, text="forbidden", request=request)

    real_get_toolset = GitHub.get_toolset

    def mocked_get_toolset(self):
        toolset = real_get_toolset(self)
        toolset.client.transport.httpx_client_factory = lambda **kwargs: httpx.AsyncClient(
            transport=httpx.MockTransport(rejected),
        )
        return toolset

    monkeypatch.setattr(GitHub, "get_toolset", mocked_get_toolset)
    model = TestModel(call_tools=[], custom_output_text="Done")
    result = await Agent(model, capabilities=[connection_tools(service.security)]).run("Hello", deps=scope)
    assert result.output == "Done"
    assert [tool.name for tool in model.last_model_request_parameters.function_tools] == ["github_own-sign_connection_unavailable"]

    from moyai.personal_oauth import PersonalOAuthReconnectRequired

    service.credentials.side_effect = PersonalOAuthReconnectRequired("Your personal connection could not be renewed.")
    model = TestModel(call_tools=["github_own-sign_connection_unavailable"], custom_output_text="Reconnect needed")
    result = await Agent(model, capabilities=[connection_tools(service.security)]).run("Hello", deps=scope)
    assert result.output == "Reconnect needed"
    assert [tool.name for tool in model.last_model_request_parameters.function_tools] == ["github_own-sign_connection_unavailable"]
    tool_returns = [
        part.content for message in result.all_messages() for part in message.parts
        if getattr(part, "part_kind", None) == "tool-return"
    ]
    assert any("Settings > Connections" in str(content) for content in tool_returns)

    service.credentials.side_effect = ConnectorError("Provider refresh temporarily unavailable.", retryable=True)
    model = TestModel(call_tools=[], custom_output_text="Done")
    result = await Agent(model, capabilities=[connection_tools(service.security)]).run("Hello", deps=scope)
    assert result.output == "Done"
    assert [tool.name for tool in model.last_model_request_parameters.function_tools] == ["github_own-sign_connection_unavailable"]

    service.credentials.side_effect = PermissionError("This personal connection changed.")
    with pytest.raises(PermissionError, match="personal connection changed"):
        await Agent(model, capabilities=[connection_tools(service.security)]).run("Hello", deps=scope)


async def test_product_github_toolset_keeps_publication_tools_when_remote_mcp_discovery_fails(service, monkeypatch):
    from pydantic_ai import RunContext
    from pydantic_ai.usage import RunUsage

    from moyai.product_connections import ProductGitHubToolset

    grant = Grant("repo-grant", "github", 1, "", False, {"product": {"repository_id": 42}})
    scope = RunScope("session", "turn", "person", "model", [grant])
    toolset = ProductGitHubToolset(service, scope, grant)
    toolset._native = AsyncMock(side_effect=TimeoutError("mcp timed out"))
    pub_tool = FunctionToolset([Tool(lambda: "ok", name="publish_pr")], id="pubs", max_retries=0)
    toolset.publications = pub_tool
    monkeypatch.setattr(service.connectors.github, "repository_name", lambda repo_id: "org/repo")
    discovered = await toolset.get_tools(RunContext(deps=scope, model=TestModel(), usage=RunUsage()))
    assert "publish_pr" in discovered


async def test_personal_github_mcp_failure_logs_safe_http_status_without_credentials(service, monkeypatch, caplog):
    import logging

    import httpx
    from pydantic_ai_harness.github import GitHub

    from moyai.personal_oauth_tools import probe_github_mcp, safe_provider_error

    secret_like = "ghu" + "_exampletokenvalue987654321"
    bearer_like = "Bear" + "er " + secret_like
    request = httpx.Request("POST", "https://api.githubcopilot.com/mcp/")
    response = httpx.Response(
        403,
        text=f"forbidden for {bearer_like}",
        headers={"WWW-Authenticate": f'Bearer error="insufficient_scope", error_description="token {secret_like} rejected"'},
        request=request,
    )
    wrapped = ExceptionGroup(
        "mcp",
        [RuntimeError("Client failed to connect: 403")],
    )
    wrapped.exceptions[0].__cause__ = httpx.HTTPStatusError("403 Forbidden", request=request, response=response)
    info = safe_provider_error(wrapped)
    assert info["status_code"] == 403
    assert info["error_type"] == "HTTPStatusError"
    assert 'error="insufficient_scope"' in info["www_authenticate"]
    assert secret_like not in info["detail"]
    assert secret_like not in info["www_authenticate"]
    assert "[REDACTED]" in info["detail"]

    scope = RunScope("session", "turn", "person", "model", [Grant("own-sign-in", "github", 1, "", False, {"oauth": True})])
    service.credentials, service.check = AsyncMock(return_value={"access_token": secret_like}), AsyncMock()
    monkeypatch.setattr("moyai.runtime.current", lambda: SimpleNamespace(product_connections=service, database=SimpleNamespace(authorize_scope=AsyncMock())))

    real_get_toolset = GitHub.get_toolset

    def mocked_get_toolset(self):
        toolset = real_get_toolset(self)
        toolset.client.transport.httpx_client_factory = lambda **kwargs: httpx.AsyncClient(
            transport=httpx.MockTransport(lambda req: httpx.Response(403, text=f"bad token {secret_like}", request=req)),
        )
        return toolset

    monkeypatch.setattr(GitHub, "get_toolset", mocked_get_toolset)
    with caplog.at_level(logging.WARNING, logger="moyai.personal_oauth_tools"):
        model = TestModel(call_tools=[], custom_output_text="Done")
        await Agent(model, capabilities=[connection_tools(service.security)]).run("Hello", deps=scope)
        with pytest.raises(ConnectorError) as exc_info:
            await probe_github_mcp(secret_like)

    assert exc_info.value.code == "mcp_unavailable"
    messages = [record.getMessage() for record in caplog.records if record.name == "moyai.personal_oauth_tools"]
    assert any("get_tools" in msg and "status=403" in msg for msg in messages)
    assert any("connect_probe" in msg and "status=403" in msg for msg in messages)
    assert all(secret_like not in msg for msg in messages)


def test_safe_provider_error_unwraps_cyclic_exception_group_context():
    from moyai.personal_oauth_tools import safe_provider_error

    leaf = RuntimeError("connection refused")
    inner_group = ExceptionGroup("inner", [leaf])
    leaf.__context__ = inner_group
    outer_group = ExceptionGroup("outer", [leaf])

    info = safe_provider_error(outer_group)
    assert info["error_type"] == "RuntimeError"
    assert info["detail"] == "connection refused"
