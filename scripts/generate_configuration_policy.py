"""Generate/check both packaged adapters from the application-owned policy."""

from __future__ import annotations

import argparse
from pathlib import Path

from moyai.configuration_policy_source import projection_text


def generate(root: Path, *, check: bool = False) -> None:
    text = projection_text()
    for relative in (
        "native/src/moyai/configuration-policy.json",
        "charts/moyai/files/config-policy.json",
    ):
        target = root / relative
        if check:
            if not target.exists() or target.read_text() != text:
                raise SystemExit(f"Stale configuration policy: {relative}; run scripts/generate_configuration_policy.py.")
        else:
            target.write_text(text)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    arguments = parser.parse_args()
    generate(Path(__file__).resolve().parents[1], check=arguments.check)
