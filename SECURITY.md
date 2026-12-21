# Security policy

## Reporting a vulnerability

Report suspected vulnerabilities privately through GitHub's private vulnerability reporting:
[open a draft security advisory](https://github.com/BerriAI/moyai/security/advisories/new) for this repository.

Please do not describe a vulnerability, or how to reproduce it, in public issues, pull requests, discussions, or commit messages. This applies to contributors and coding agents too: if a change you are making fixes a security problem, report it privately first and keep the public description neutral.

Include what you can: affected component and version, impact, and steps to reproduce. We will acknowledge the report, keep you updated, and credit you in the advisory if you wish.

## Scope

- Code in this repository: the server, runner, web UI, and shared packages.
- Container images, sandbox images, and the Helm chart built from this repository.
- `scripts/install.sh` and the CI and release workflows in `.github/`.

Vulnerabilities in third-party dependencies should go to their maintainers; tell us too if Moyai's use of the dependency makes it exploitable.

## Supported versions

Only the latest release receives security fixes.
