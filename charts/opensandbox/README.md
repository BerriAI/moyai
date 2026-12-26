# OpenSandbox 1.3.1

Install `opensandbox-1.3.1.tgz`, not this directory. See [deployment and registry mirrors](../../docs/deploy.md#install-opensandbox).

Source: [OpenSandbox commit 0ffc3cf1b75b88027dd208582366944e7bb0dd2d](https://github.com/opensandbox-group/OpenSandbox/tree/0ffc3cf1b75b88027dd208582366944e7bb0dd2d/manifests/charts), Apache-2.0 (license inside the package). The package bundles the six local dependencies without changing their templates. The root values replace upstream defaults with Docker Hub manifest digests, including the two images embedded in the server configuration.

For maintainers only: download the GitHub source tarball for that full commit, then run `python3 -I charts/opensandbox/package.py /path/to/source.tar.gz` from the Moyai root. For upgrades, compare the upstream umbrella defaults and server TOML, refresh the `opensandbox/*:release-1.3.1` manifest list digests in `values.yaml` for the new release, and update the version and package SHA-256 in the installer, CI and deployment guide. Keep published package paths immutable for older installers.
