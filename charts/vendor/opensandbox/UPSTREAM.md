# Vendored OpenSandbox charts

This directory is an unmodified copy of `manifests/charts` from OpenSandbox, plus its `LICENSE`. [`scripts/install.sh`](../../../scripts/install.sh) installs the `opensandbox` umbrella chart from here, so an install from a checkout fetches no chart from the network.

| | |
| --- | --- |
| Repository | https://github.com/opensandbox-group/OpenSandbox |
| Commit | `0ffc3cf1b75b88027dd208582366944e7bb0dd2d` (tag `release-1.3.1`) |
| Source archive | `https://github.com/opensandbox-group/OpenSandbox/archive/<commit>.tar.gz`, sha256 `7f5597d9ca7cc52f771300e0d95b42afcffae0b4ddf2d6bcea26dc2308358f12` |
| License | Apache-2.0, see [LICENSE](LICENSE) |

## Update

1. Pick the release tag, resolve it to a commit, and download the source archive for that commit. Record the archive's sha256.
2. Replace this directory's contents with the archive's `manifests/charts` and `LICENSE`, without changes. Leave out any `charts/` subdirectories built by `helm dependency build`.
3. Resolve the digest of each `release-<version>` image: `server`, `controller`, `execd`, `egress` and `image-committer` under `opensandbox/` on the registry the chart names. Check that Docker Hub's `opensandbox/*` images carry the same digests.
4. In `scripts/install.sh`, update `OSB_PINNED_VERSION`, `OSB_PINNED_COMMIT`, `OSB_SOURCE_SHA256` and `osb_digest`, and the table above.
5. Run `node --test scripts/opensandbox-scoped-rbac.test.mjs` and `bash scripts/install.sh --dry-run`, and check the image lines in the server's `configToml` that the script rewrites still exist.
