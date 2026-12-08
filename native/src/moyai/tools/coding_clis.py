from __future__ import annotations

import modal

from .base import WorkspaceTool


class CodingClis(WorkspaceTool):
    """Codex, Claude Code and OpenCode, with the LiteLLM SDK and runner that drive them for a session.

    The CLIs are locked in package.json and installed by OpenComputerUse's `npm ci`.
    """

    def install(self, image: modal.Image) -> modal.Image:
        from ..agent import PACKAGE_ROOT

        bins = "/opt/moyai/tools/node_modules/.bin"
        return image.run_commands(
            # Claude Code and OpenCode place their native binary in an install script.
            "npm rebuild --prefix /opt/moyai/tools @anthropic-ai/claude-code opencode-ai && "
            f"ln -sf {bins}/codex {bins}/claude {bins}/opencode /usr/local/bin/",
            "uv venv /opt/moyai/harness && uv pip install --python /opt/moyai/harness/bin/python "
            "litellm==1.112.3 starlette uvicorn",
            # OpenCode otherwise installs this during a chat's first turn, stalling it for about a minute.
            # The folder is where the LiteLLM SDK keeps OpenCode's config between turns.
            'npm install --ignore-scripts --prefix "$HOME/.cache/litellm-harness/opencode/config/opencode" '
            "@opencode-ai/plugin@$(node -p \"require('/opt/moyai/tools/package.json').dependencies['opencode-ai']\")",
        ).add_local_file(PACKAGE_ROOT / "harness_runner.py", "/opt/moyai/harness_runner.py", copy=True)
