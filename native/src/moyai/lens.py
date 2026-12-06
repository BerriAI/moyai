import re
from collections.abc import AsyncIterator, Awaitable, Callable, Iterable
from http.cookies import CookieError, SimpleCookie
from urllib.parse import quote, urlencode, urlsplit
from uuid import UUID

import httpx
from app.public_url import app_path, origin
from fastapi import APIRouter, Depends, HTTPException, Request
from starlette.responses import HTMLResponse, RedirectResponse, Response, StreamingResponse

COOKIE = "lens_session"
MOUNT_COOKIE = "moyai_lens_session"
METHODS = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]
SAFE_METHODS = frozenset(("GET", "HEAD", "OPTIONS"))
HOP_HEADERS = frozenset((
    b"connection", b"keep-alive", b"proxy-authenticate", b"proxy-authorization",
    b"proxy-connection", b"te", b"trailer", b"transfer-encoding", b"upgrade",
))
ROOT_PREFIXES = frozenset(("auth", "health", "models", "model_group", "ui", "v1"))
PRIVATE_PREFIXES = frozenset(("internal", "lens-ingest"))
FRAME_POLICY = (
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; "
    "frame-ancestors 'self'; base-uri 'self'; object-src 'none'"
)
SIGN_IN_PAGE = """<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to Lens</title>
<style>
  :root { color-scheme: light dark; font: 16px system-ui, sans-serif; }
  main { max-width: 24rem; margin: 4rem auto; padding: 1.5rem; }
  form { display: grid; gap: .75rem; }
  input, button { font: inherit; padding: .55rem .75rem; border: 1px solid GrayText; border-radius: .5rem; }
</style>
<main>
  <h1>Sign in to Lens</h1>
  <form autocomplete="off">
    <label for="token">Admin token</label>
    <input id="token" type="password" autocomplete="off" required>
    <button type="submit">Sign in</button>
    <p role="alert" hidden></p>
  </form>
</main>
<script>
  const form = document.querySelector("form");
  const input = document.querySelector("input");
  const button = document.querySelector("button");
  const error = document.querySelector('[role="alert"]');
  form.addEventListener("submit", async event => {
    event.preventDefault();
    button.disabled = true;
    error.hidden = true;
    const body = JSON.stringify({token: input.value});
    input.value = "";
    try {
      const response = await fetch("../auth/session", {
        method: "POST", headers: {"Content-Type": "application/json"}, body,
      });
      if (response.ok) {
        await response.arrayBuffer();
        location.reload();
        return;
      }
      error.textContent = response.status === 401 ? "Incorrect Lens admin token." : "Could not sign in to Lens.";
    } catch {
      error.textContent = "Could not reach Lens.";
    }
    error.hidden = false;
    button.disabled = false;
    input.focus();
  });
</script>
</html>
"""


def validate_url(value: str) -> str:
    if not value:
        return ""
    url = urlsplit(value)
    if (url.scheme not in {"http", "https"} or not url.hostname or url.username is not None
            or url.password is not None or url.path not in {"", "/"} or url.query or url.fragment
            or any(c.isspace() or c == "\\" or ord(c) < 32 for c in value)):
        raise ValueError("MOYAI_LENS_URL must be an HTTP(S) origin without credentials.")
    _ = url.port
    return origin(value)


def is_lens_path(path: str) -> bool:
    return path == "/lens" or path.startswith("/lens/")


def upstream_path(path: str) -> str:
    if not path:
        return "/ui/"
    prefix = path.partition("/")[0]
    if (prefix in PRIVATE_PREFIXES or any(part in {".", ".."} for part in path.split("/"))
            or path.startswith("/") or "\\" in path or any(ord(c) < 32 for c in path)):
        raise HTTPException(404, "Lens path not found.")
    return ("/" if prefix in ROOT_PREFIXES else "/lens/") + quote(path, safe="/")


def end_to_end(headers: Iterable[tuple[bytes, bytes]]) -> list[tuple[bytes, bytes]]:
    pairs = [(name.lower(), value) for name, value in headers]
    nominated = {item.strip().lower() for name, value in pairs if name == b"connection" for item in value.split(b",")}
    return [(name, value) for name, value in pairs if name not in HOP_HEADERS and name not in nominated]


def lens_cookie(value: bytes, path: str, *, secure: bool) -> bytes | None:
    cookie: SimpleCookie = SimpleCookie()
    try:
        cookie.load(value.decode("latin-1"))
    except CookieError:
        return None
    if COOKIE not in cookie:
        return None
    cookie[MOUNT_COOKIE] = cookie[COOKIE].value
    session = cookie[MOUNT_COOKIE]
    session.update(dict(cookie[COOKIE]))
    session["path"] = path
    session["domain"] = ""
    session["httponly"] = True
    if secure:
        session["secure"] = True
    return session.OutputString().encode("latin-1")


class LensProxy:
    def __init__(self, url: str, public_url: str, *, transport: httpx.AsyncBaseTransport | None = None):
        self.url = url
        self.public_url = public_url
        self.mount = app_path(public_url, "/lens")
        self.ui_url = self.mount + "/ui/"
        self.transport = transport

    def clear_cookie(self, response: Response) -> None:
        response.delete_cookie(MOUNT_COOKIE, path=self.mount + "/", httponly=True)

    def router(self, authenticate: Callable[[Request], Awaitable[None]]) -> APIRouter:
        router = APIRouter(dependencies=[Depends(authenticate)], include_in_schema=False)
        router.add_api_route("/lens", self.forward, methods=METHODS)
        router.add_api_route("/lens/{path:path}", self.forward, methods=METHODS)
        return router

    def upstream_headers(self, request: Request, path: str) -> list[tuple[bytes, bytes]]:
        omitted = {b"host", b"cookie", b"origin", b"referer", b"authorization", b"accept-encoding"}
        headers = [
            (name, value) for name, value in end_to_end(request.headers.raw)
            if name not in omitted and not name.startswith((b"cf-", b"x-", b"forwarded"))
        ]
        if MOUNT_COOKIE in request.cookies:
            cookie = SimpleCookie()
            cookie[COOKIE] = request.cookies[MOUNT_COOKIE]
            headers.append((b"cookie", cookie[COOKIE].OutputString().encode("latin-1")))
        if request.method not in SAFE_METHODS:
            headers.append((b"origin", self.url.encode("ascii")))
        if path == "/ui" or path.startswith("/ui/"):
            headers.append((b"x-lens-ui-mount", self.ui_url.rstrip("/").encode("ascii")))
        headers.append((b"accept-encoding", b"identity"))
        return headers

    def response_headers(self, response: httpx.Response) -> list[tuple[bytes, bytes]]:
        headers = []
        for name, value in end_to_end(response.headers.raw):
            if name == b"set-cookie":
                rewritten = lens_cookie(value, self.mount + "/", secure=urlsplit(self.public_url).scheme == "https")
                if rewritten is None:
                    continue
                value = rewritten
            elif name == b"location":
                location = urlsplit(value.decode("latin-1"))
                if (location.scheme or location.netloc) and origin(location.geturl()) != self.url:
                    continue
                if location.path.startswith("/"):
                    path = location.path
                    if not path.startswith(self.mount + "/"):
                        path = self.mount + "/" + path.removeprefix("/").removeprefix("lens/")
                    value = location._replace(scheme="", netloc="", path=path).geturl().encode("latin-1")
            headers.append((name, value))
        return headers

    async def resolve_session(self, client: httpx.AsyncClient, request: Request, session_id: UUID) -> str | None:
        sql = (
            "SELECT TraceId AS trace_id FROM otel_traces "
            f"WHERE JSONExtractString(SpanAttributes['metadata'], 'moyai_session_id') = '{session_id}' "
            "AND SpanAttributes['moyai.turn.id'] != '' "
            "ORDER BY Timestamp DESC LIMIT 1"
        )
        headers = [(name, value) for name, value in self.upstream_headers(request, "") if name == b"cookie"]
        response = await client.post("/v1/traces/query", headers=headers + [(b"origin", self.url.encode("ascii"))],
                                     json={"sql": sql})
        if response.status_code == 401:
            return None
        if response.is_success:
            rows = response.json().get("data", [])
            if rows and re.fullmatch(r"[0-9a-f]{32}", trace_id := rows[0].get("trace_id", "")):
                return urlencode({"tab": "traces", "trace": trace_id})
        return urlencode({"tab": "traces", "q": f"trace_id:{session_id}"})

    async def ui_entry(self, client: httpx.AsyncClient, request: Request) -> Response | None:
        value = request.query_params.get("moyai_session")
        try:
            session_id = UUID(value) if value else None
        except ValueError:
            raise HTTPException(400, "Invalid Moyai session ID.") from None
        if MOUNT_COOKIE in request.cookies:
            if session_id is not None:
                query = await self.resolve_session(client, request, session_id)
                if query is not None:
                    return RedirectResponse(f"{self.ui_url}?{query}", status_code=303)
            else:
                response = await client.get("/auth/session", headers=self.upstream_headers(request, "/auth/session"))
                if response.is_success:
                    return None
                if response.status_code != 401:
                    raise HTTPException(502, "Lens is unavailable.")
        return HTMLResponse(SIGN_IN_PAGE, headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})

    async def forward(self, request: Request, path: str = "") -> Response:
        if request.method not in SAFE_METHODS:
            expected = origin(self.public_url or str(request.base_url))
            if request.headers.get("origin") != expected:
                raise HTTPException(403, "This request must come from the workspace.")
        if not path and request.method in {"GET", "HEAD"}:
            query = request.url.query
            return RedirectResponse(self.ui_url + (f"?{query}" if query else ""))
        upstream = upstream_path(path)
        client = httpx.AsyncClient(base_url=self.url, transport=self.transport, trust_env=False, timeout=30)
        try:
            if (
                request.method in {"GET", "HEAD"}
                and upstream == "/ui/"
                and (entry := await self.ui_entry(client, request)) is not None
            ):
                await client.aclose()
                return entry
            query = request.scope.get("query_string", b"")
            url = httpx.URL(upstream).copy_with(query=query or None)
            outbound = client.build_request(
                request.method, url, headers=self.upstream_headers(request, upstream),
                content=request.stream() if any(h in request.headers for h in ("content-length", "transfer-encoding")) else None,
            )
            outbound.headers.pop("connection", None)
            response = await client.send(outbound, stream=True)
        except httpx.HTTPError:
            await client.aclose()
            raise HTTPException(502, "Lens is unavailable.") from None
        except BaseException:
            await client.aclose()
            raise

        async def body() -> AsyncIterator[bytes]:
            try:
                async for chunk in response.aiter_raw():
                    yield chunk
            finally:
                await response.aclose()
                await client.aclose()

        result = StreamingResponse(body(), status_code=response.status_code)
        result.raw_headers = self.response_headers(response)
        return result
