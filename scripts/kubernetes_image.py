"""Package the real Moyai workspace image for Docker/EKS (no cloud operations)."""
import argparse
from pathlib import Path

from scripts.workspace_image import WorkspaceImage


def package(destination: Path) -> None:
    destination.mkdir(parents=True, exist_ok=True)
    for name, content in WorkspaceImage(transport="kubernetes").files().items():
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    package(args.output)
    print(f"Workspace Docker build context: {args.output}")
