#!/usr/bin/env bash
# Install local Moyai from a release tag, so `moyai` runs from any folder:
#
#   curl -fsSL https://raw.githubusercontent.com/BerriAI/moyai/main/scripts/install-local.sh | bash -s -- v2026.1230.353
#
# It downloads that release's source, builds the same package `npx @berriai/moyai` would fetch, and installs it
# with npm. Without a tag it installs the latest release. Needs Node.js 22 or later, npm, curl and tar.
#
# An installed Moyai runs this itself to stay current. With `--stage <folder>` it builds the package and leaves it
# in that folder for the next launch to install, so nothing that is running changes.
set -euo pipefail

REPO="${MOYAI_REPO:-BerriAI/moyai}"
TAG=""
STAGE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --stage)
      [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || { echo "--stage needs a folder." >&2; exit 1; }
      STAGE="$2"
      shift 2
      ;;
    *)
      TAG="$1"
      shift
      ;;
  esac
done

fail() {
  echo "$*" >&2
  exit 1
}

for tool in node npm curl tar; do
  command -v "$tool" >/dev/null || fail "Install $tool first, then run this again."
done
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' ||
  fail "Moyai needs Node.js 22 or later. This is $(node --version)."

if [[ -z "$TAG" ]]; then
  # The latest release's page redirects to its tag, which needs no API token.
  latest=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest")
  TAG="${latest##*/}"
fi
[[ "$TAG" == v* ]] || TAG="v$TAG"
[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.-]*$ ]] || fail "Not a release tag: $TAG. See https://github.com/$REPO/releases."
version="${TAG#v}"

# npm writes the package and the command into these two folders. Test the nearest one that exists.
writable() {
  local dir
  for dir in "$1/lib/node_modules/@berriai/moyai" "$1/bin"; do
    while [[ ! -e "$dir" ]]; do dir=$(dirname "$dir"); done
    [[ -d "$dir" && -w "$dir" ]] || return 1
  done
}
# Where npm puts commands is already on PATH. When you cannot write there, install under ~/.local instead of asking for sudo.
prefix="${MOYAI_INSTALL_PREFIX:-$(npm prefix -g)}"
if [[ -z "${MOYAI_INSTALL_PREFIX:-}" ]] && ! writable "$prefix"; then
  prefix="$HOME/.local"
fi
[[ -n "$STAGE" ]] || writable "$prefix" || fail "Cannot write to $prefix. Set MOYAI_INSTALL_PREFIX to a folder you own."

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

echo "Downloading Moyai $version"
curl -fsSL -o "$work/source.tar.gz" "https://github.com/$REPO/archive/refs/tags/$TAG.tar.gz" 2>/dev/null ||
  fail "Could not download $TAG. See https://github.com/$REPO/releases."
tar -xzf "$work/source.tar.gz" -C "$work" --strip-components=1
[[ -f "$work/scripts/local/pack.mjs" ]] || fail "$TAG is older than local Moyai. Pick a newer release."

echo "Building it. This takes a few minutes."
(
  cd "$work"
  npm ci --include=dev --no-audit --no-fund
  node scripts/local/pack.mjs "$version" dist/npm
  cd dist/npm
  npm pack --silent >/dev/null
) >"$work/build.log" 2>&1 || {
  tail -n 40 "$work/build.log" >&2
  fail "The build failed."
}

if [[ -n "$STAGE" ]]; then
  mkdir -p "$STAGE"
  # Moved in under a name of its own first, so a launch never installs half a package and two builds never share one.
  partial=$(mktemp "$STAGE/partial.XXXXXX")
  mv "$work"/dist/npm/berriai-moyai-*.tgz "$partial"
  mv "$partial" "$STAGE/berriai-moyai-$version.tgz"
  echo "Built Moyai $version. The next launch installs it."
  exit 0
fi

npm install --global --prefix "$prefix" --no-audit --no-fund --loglevel=error "$work"/dist/npm/berriai-moyai-*.tgz

bin="$prefix/bin"
echo "Installed Moyai $("$bin/moyai" --version) in $bin"
echo "To remove it: npm uninstall --global --prefix \"$prefix\" @berriai/moyai"
case ":$PATH:" in
  *":$bin:"*) echo "Run: moyai" ;;
  *) echo "Add $bin to your PATH, then run: moyai" ;;
esac
