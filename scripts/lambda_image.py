"""Package only the current native workspace tools and Lambda transport."""
import argparse
import hashlib
import json
import sys
import zipfile
from contextlib import closing
from pathlib import Path
from uuid import uuid4

import boto3

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts.workspace_image import ARCHITECTURES, DEFAULT_IMAGE, ROOT, WorkspaceImage


def package(destination: Path, image: WorkspaceImage = DEFAULT_IMAGE) -> str:
    destination.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(destination, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, content in sorted(image.files().items()):
            entry = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_DEFLATED
            # AWS preserves ZIP permissions in the Docker build context.
            # ZipInfo otherwise defaults to 0600, unreadable by the guest user.
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, content)
    return hashlib.sha256(destination.read_bytes()).hexdigest()


def image_request(
    region: str, name: str, bucket: str, key: str, role: str, *,
    architecture: str = "arm64", image: WorkspaceImage = DEFAULT_IMAGE,
) -> dict:
    if architecture not in ARCHITECTURES:
        raise ValueError("Lambda architecture must be arm64 or amd64")
    return {
        "name": name, "clientToken": uuid4().hex,
        "baseImageArn": f"arn:aws:lambda:{region}:aws:microvm-image:al2023-1",
        "baseImageVersion": "4",
        "buildRoleArn": role, "codeArtifact": {"uri": f"s3://{bucket}/{key}"},
        "cpuConfigurations": [{"architecture": ARCHITECTURES[architecture]}],
        "resources": [{"minimumMemoryInMiB": 8192}],
        **({"additionalOsCapabilities": ["ALL"]} if image.guest_agent else {}),
        "egressNetworkConnectors": [
            f"arn:aws:lambda:{region}:aws:network-connector:aws-network-connector:INTERNET_EGRESS",
        ],
        "hooks": {
            "port": image.port,
            "microvmImageHooks": {"ready": "ENABLED", "readyTimeoutInSeconds": 1800},
            "microvmHooks": {
                "suspend": "ENABLED", "suspendTimeoutInSeconds": 30,
                "resume": "ENABLED", "resumeTimeoutInSeconds": 30,
            },
        },
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / ".data/lambda-native-image.zip")
    parser.add_argument("--create", action="store_true")
    parser.add_argument("--profile")
    parser.add_argument("--region", default="us-east-1")
    parser.add_argument("--name", default="moyai-native-workspace")
    parser.add_argument("--bucket")
    parser.add_argument("--build-role-arn")
    parser.add_argument("--architecture", choices=ARCHITECTURES, default="arm64")
    parser.add_argument("--distribution", choices=["ubuntu", "debian"], default="ubuntu")
    parser.add_argument("--user", choices=["nonroot", "root"], default="nonroot")
    parser.add_argument("--guest-agent", action="store_true", help="Include the disabled-by-default L4 guest runner")
    args = parser.parse_args()
    if args.create and (not args.bucket or not args.build_role_arn):
        parser.error("--create requires --bucket and --build-role-arn")
    image = WorkspaceImage(distribution=args.distribution, user=args.user, guest_agent=args.guest_agent)
    digest = package(args.output, image)
    print(json.dumps({
        "package": str(args.output), "sha256": digest, "architecture": args.architecture,
        "distribution": image.distribution, "user": image.user, "port": image.port,
    }))
    if args.create:
        session = boto3.Session(profile_name=args.profile, region_name=args.region)
        key = f"moyai-image-builds/{digest}.zip"
        with closing(session.client("s3")) as s3:
            s3.upload_file(str(args.output), args.bucket, key, ExtraArgs={"ServerSideEncryption": "AES256"})
        with closing(session.client("lambda-microvms")) as client:
            result = client.create_microvm_image(**image_request(
                args.region, args.name, args.bucket, key, args.build_role_arn,
                architecture=args.architecture, image=image,
            ))
        print(json.dumps({key: result.get(key) for key in ("imageArn", "imageVersion", "state")}))
