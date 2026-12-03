"""Prepare protected keystores and rotation candidates; print public registration only."""

from __future__ import annotations

import argparse
import json
from dataclasses import replace
from pathlib import Path
from uuid import UUID, uuid4

from cryptography.hazmat.primitives.asymmetric import ec
from jwt.algorithms import ECAlgorithm

from ..deployment_config import InstallationError, read_private_json, write_private_json
from .keys import InstallationKeys


def prepare_rotation(source: Path, target: Path, kind: str) -> InstallationKeys:
    if kind not in {"client-auth", "dpop"}:
        raise InstallationError("Choose client-auth or dpop rotation.")
    record = read_private_json(source)
    current = InstallationKeys.read(source, UUID(record["installation_id"]))
    if source.resolve() == target.resolve() or target.exists() or target.is_symlink():
        raise InstallationError("Prepare rotation in a new protected file; keep the active keystore.")
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if target.parent.resolve() != target.parent.absolute() or target.parent.stat().st_mode & 0o077:
        raise InstallationError("The replacement keystore directory must be private (0700) with no symlinks.")
    key = ec.generate_private_key(ec.SECP256R1())
    replacement = replace(current, **({"client_auth": key} if kind == "client-auth" else {"dpop": key}))
    write_private_json(target, {
        "version": 1, "installation_id": str(replacement.installation_id),
        "client_auth": json.loads(ECAlgorithm.to_jwk(replacement.client_auth)),
        "dpop": json.loads(ECAlgorithm.to_jwk(replacement.dpop)),
    }, replace=False)
    return InstallationKeys.read(target, current.installation_id)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--redirect-uri", required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    create = commands.add_parser("create")
    create.add_argument("--file", type=Path, required=True)
    rotate = commands.add_parser("prepare-rotation")
    rotate.add_argument("--source", type=Path, required=True)
    rotate.add_argument("--output", type=Path, required=True)
    rotate.add_argument("--kind", choices=("client-auth", "dpop"), required=True)
    args = parser.parse_args()
    try:
        if args.command == "create":
            if args.file.exists() or args.file.is_symlink():
                raise InstallationError("Choose a new keystore file.")
            keys = InstallationKeys.create(args.file.absolute(), uuid4())
        else:
            keys = prepare_rotation(args.source.absolute(), args.output.absolute(), args.kind)
        print(keys.registration(args.redirect_uri).model_dump_json())
    except (InstallationError, ValueError, KeyError, OSError):
        parser.exit(1, "Could not prepare the protected Gateway keystore. Check paths and permissions.\n")


if __name__ == "__main__":
    main()
