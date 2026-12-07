import os
import stat
import sys
import textwrap
from dataclasses import dataclass, field
from pathlib import Path

import pytest

from moyai_sdk import Harness, HarnessResult, Setup, TextBlock, ToolUseBlock
from moyai_sdk.types import AssistantMessage


@dataclass
class FakeHarness(Harness):
    """A harness that answers without launching anything, and remembers what it was asked."""

    name: str = "Fake"
    setups: list[Setup] = field(default_factory=list)
    missing: str | None = None
    error: Exception | None = None
    cost: float | None = 0.25
    tasks: list = field(default_factory=list)

    def unavailable_reason(self):
        return self.missing

    async def run(self, task):
        self.tasks.append(task)
        yield AssistantMessage([ToolUseBlock("call-1", "Bash", {"command": "ls"})], task.model_id)
        if self.error is not None:
            raise self.error
        yield AssistantMessage([TextBlock(f"done: {task.prompt}")], task.model_id)
        yield HarnessResult(result=f"done: {task.prompt}", session_id="session-1", total_cost_usd=self.cost)


@pytest.fixture
def state(tmp_path):
    return tmp_path / "router.json"


@pytest.fixture
def fakes():
    """Two harnesses with one setup each; "Strong" has the better record but costs more."""
    cheap = FakeHarness("Cheap", [Setup("Cheap + small", cost=1.0, harness="Cheap", model="small")])
    strong = FakeHarness("Strong", [Setup("Strong + big", cost=5.0, harness="Strong", model="big")])
    return cheap, strong


@pytest.fixture
def fake_cli(tmp_path, monkeypatch):
    """Put a stand-in binary on PATH that records its arguments and prints the given JSONL lines."""

    def install(binary: str, lines: list[str], exit_code: int = 0) -> Path:
        bin_dir = tmp_path / "bin"
        bin_dir.mkdir(exist_ok=True)
        argv_file = tmp_path / f"{binary}.argv"
        script = bin_dir / binary
        script.write_text(
            textwrap.dedent(
                f"""\
                #!{sys.executable}
                import json, sys
                open({str(argv_file)!r}, "w").write(json.dumps(sys.argv[1:]))
                for line in {lines!r}:
                    print(line)
                sys.exit({exit_code})
                """
            )
        )
        script.chmod(script.stat().st_mode | stat.S_IEXEC)
        monkeypatch.setenv("PATH", f"{bin_dir}{os.pathsep}{os.environ['PATH']}")
        return argv_file

    return install
