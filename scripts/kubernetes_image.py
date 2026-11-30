"""Package the real Moyai workspace image for Docker/EKS (no cloud operations)."""
import argparse
import tempfile
import zipfile
from pathlib import Path

from scripts.lambda_image import package as lambda_package

ROOT = Path(__file__).resolve().parents[1]


def package(destination: Path) -> None:
    destination.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as temporary:
        archive_path = Path(temporary) / "workspace.zip"
        lambda_package(archive_path)
        with zipfile.ZipFile(archive_path) as archive:
            archive.extractall(destination)
    source = (destination / "Dockerfile").read_text()
    entrypoint = 'EXPOSE 80\nCMD ["python", "/opt/moyai-lambda/service.py"]'
    if source.count(entrypoint) != 1:
        raise ValueError("The shared workspace Dockerfile must expose exactly one Lambda transport entrypoint.")
    source = source.replace(
        entrypoint,
        'COPY service-kubernetes.py /opt/moyai-kubernetes/service.py\n'
        'EXPOSE 8443\nCMD ["python", "/opt/moyai-kubernetes/service.py"]',
    )
    (destination / "Dockerfile").write_text(source)
    (destination / "service-kubernetes.py").write_bytes((ROOT / "native/kubernetes_guest/service.py").read_bytes())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    package(args.output)
    print(f"Workspace Docker build context: {args.output}")
