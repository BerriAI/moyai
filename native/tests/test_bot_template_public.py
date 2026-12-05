"""Public snapshot preview never opens a protected application route."""


import pytest
from starlette.requests import Request

from moyai.bot_template_routes import public_landing


@pytest.mark.parametrize(("method", "path", "allowed"), [
    ("GET", "/bot-template", True),
    ("HEAD", "/bot-template", True),
    ("POST", "/bot-template", False),
    ("POST", "/api/public/bot-template-preview", True),
    ("GET", "/api/public/bot-template-preview", False),
    ("POST", "/api/bot-templates/copy-public", False),
    ("GET", "/api/bot-templates", False),
    ("GET", "/api/me", False),
    ("GET", "/", False),
    ("GET", "/bot-template/extra", False),
    ("GET", "/assets/index-abcdefgh.js", True),
    ("POST", "/assets/index-abcdefgh.js", False),
    ("GET", "/assets/appearance.js", True),
    ("GET", "/assets/unhashed-private.json", False),
    ("GET", "/assets/nested/index-abcdefgh.js", False),
])
def test_only_preview_and_public_application_assets_bypass_the_product_gate(method, path, allowed):
    request = Request({"type": "http", "method": method, "path": path, "headers": []})
    assert public_landing(request) == allowed
