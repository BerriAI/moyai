# Vendored OpenSandbox chart

This directory is a copy of the OpenSandbox 1.3.1 Helm chart, so Moyai installs never fetch it from the upstream project.

| | |
| --- | --- |
| Upstream | https://github.com/opensandbox-group/OpenSandbox (formerly `alibaba/OpenSandbox`) |
| Tag | `release-1.3.1` |
| Commit | `0ffc3cf1b75b88027dd208582366944e7bb0dd2d` |
| Source | `manifests/charts/opensandbox`, with its sibling subcharts copied into `charts/` |
| License | Apache-2.0, see [LICENSE](LICENSE) |

## Changes from upstream

- The subcharts (`base`, `controller`, `server`, `ingress-gateway`, `node-agent`, `fast-sandbox`) are unpacked under `charts/`, so `helm install` works without `helm dependency build`. Upstream's `.gitignore` for `charts/` is removed.
- Each default OpenSandbox image is pinned to the digest its `release-1.3.1` tag had when vendored. The digests are the same on `sandbox-registry.cn-zhangjiakou.cr.aliyuncs.com/opensandbox/*` and `docker.io/opensandbox/*`.

| Image | Digest | Set in |
| --- | --- | --- |
| `controller` | `sha256:fd5d485a4c3e409f72971812f4c3634a8b266acc4c26ce6537baa39bc3cc9b18` | `charts/controller/values.yaml` |
| `server` | `sha256:2e529fbadc4ac4758303a08020bb4661b98f2d594b758fa895d30d7b2aaa2985` | `charts/server/values.yaml` |
| `execd` | `sha256:773e18fdef801f446f084bda3ed38271731e79549abf27e505a3e8cc8915cda8` | `charts/server/values.yaml` (`configToml`) |
| `egress` | `sha256:848590c0e39639f6054337834b200bbc610e3cb3a0769bad5faf978b2956c9dd` | `charts/server/values.yaml` (`configToml`) |
| `image-committer` | `sha256:35df1271820ecc4afced80165107e2f19c583e2420c2db2c5e4ece0fb790e649` | `values.yaml`, `charts/controller/values.yaml` |
| `nodeagent` | `sha256:8e340cba1e06c00dca931d0b6938d60ddfe42bf079bf3d6c77e9b662dd31f780` | `charts/node-agent/values.yaml` (disabled by default) |
| `ingress` | `sha256:5a1d5b02845ff9624fa4d7670fbaa37db8833c05a3cbbbdceb37d9f2e8d799b3` | `charts/ingress-gateway/values.yaml` (disabled by default) |

The `fast-sandbox` subchart is disabled, unused by Moyai, and left as upstream ships it.

## Updating

1. Download `https://github.com/opensandbox-group/OpenSandbox/archive/<commit>.tar.gz` for the new release commit.
2. Replace this directory with its `manifests/charts/opensandbox`, copy the sibling subcharts into `charts/`, and copy the root `LICENSE`.
3. Look up each image's digest for the new tag (for example `crane digest sandbox-registry.cn-zhangjiakou.cr.aliyuncs.com/opensandbox/server:release-X.Y.Z`) and pin it as `tag: "release-X.Y.Z@sha256:..."`, or append `@sha256:...` to full image references.
4. Update this file and `OPENSANDBOX_VERSION` in `scripts/install.sh`.
5. Run `scripts/check-opensandbox-vendor.sh --update` to record the chart hash in `scripts/install.sh`, then run it again without `--update`.
