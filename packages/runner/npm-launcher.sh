#!/bin/sh
# Every published npm bundles tar 7, which has critical vulnerabilities that only tar 8 fixes, so the image
# carries no npm. Corepack downloads this one on first use, checks its hash and keeps it in the user's cache.
# Ship npm in the image again once a release bundles tar 8: https://github.com/npm/cli/issues/10404
npm_version=10.9.11+sha512.3da90f8750d59cdb9ac567a167d74341cbc1026a49abb9271e20d62864b14f9f15d757035426732e1d8dfa98cc51a4f668a6e3cdfa5b82d73c31731e80dec88c

# Corepack does not read npm's own settings for a registry mirror or a private certificate authority.
registry="${COREPACK_NPM_REGISTRY:-${npm_config_registry:-$NPM_CONFIG_REGISTRY}}"
[ -z "$registry" ] || export COREPACK_NPM_REGISTRY="${registry%/}"
cafile="${NODE_EXTRA_CA_CERTS:-${npm_config_cafile:-$NPM_CONFIG_CAFILE}}"
[ -z "$cafile" ] || export NODE_EXTRA_CA_CERTS="$cafile"

# Like npm itself, run in any project, even one whose package.json asks for another package manager.
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_PROJECT_SPEC=0
exec /usr/local/bin/corepack "${0##*/}@$npm_version" "$@"
