from __future__ import annotations

import modal

from .base import WorkspaceTool


class CodingClis(WorkspaceTool):
    """Claude Code, Codex and OpenCode, with the runner that drives each through its own interface.

    The Claude Agent SDK and the Codex SDK each bring the CLI build they were released with, so
    raising a pin raises both together. OpenCode is locked in package.json and installed by
    OpenComputerUse's `npm ci`.
    """

    def install(self, image: modal.Image) -> modal.Image:
        from ..agent import PACKAGE_ROOT

        return image.run_commands(
            # OpenCode places its native binary in an install script.
            "npm rebuild --prefix /opt/moyai/tools opencode-ai && "
            "ln -sf /opt/moyai/tools/node_modules/.bin/opencode /usr/local/bin/",
            "uv venv /opt/moyai/harness && uv pip install --python /opt/moyai/harness/bin/python "
            "claude-agent-sdk==0.2.190 openai-codex==0.174.0 httpx uvicorn",
            # OpenCode otherwise installs this into its config folder during a chat's first turn,
            # stalling it for about a minute.
            'npm install --ignore-scripts --prefix "$HOME/.config/opencode" '
            "@opencode-ai/plugin@$(node -p \"require('/opt/moyai/tools/package.json').dependencies['opencode-ai']\")",
        ).add_local_file(PACKAGE_ROOT / "harness_runner.py", "/opt/moyai/harness_runner.py", copy=True)
