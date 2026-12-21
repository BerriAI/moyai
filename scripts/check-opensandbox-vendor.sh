#!/usr/bin/env bash
# Check the vendored OpenSandbox chart in charts/opensandbox:
#   - scripts/install.sh carries the chart's current hash, so a downloaded
#     install.sh only accepts this exact chart;
#   - every OpenSandbox image the chart renders is pinned by digest.
# Pass --update after changing the chart to write the new hash into install.sh.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
chart="$root/charts/opensandbox"
install="$root/scripts/install.sh"

# Keep in step with tree_sha256 in scripts/install.sh.
tree_sha256() {
  local sum="sha256sum"
  command -v sha256sum >/dev/null 2>&1 || sum="shasum -a 256"
  (cd "$1" && find . -type f -print | LC_ALL=C sort | while IFS= read -r f; do $sum "$f"; done) |
    $sum | cut -d ' ' -f 1
}

want="$(tree_sha256 "$chart")"
have="$(sed -n 's/^OPENSANDBOX_CHART_SHA256="\(.*\)"$/\1/p' "$install")"
if [ "${1:-}" = "--update" ]; then
  sed -i.bak "s/^OPENSANDBOX_CHART_SHA256=\".*\"\$/OPENSANDBOX_CHART_SHA256=\"$want\"/" "$install"
  rm -f "$install.bak"
  have="$want"
fi
if [ "$have" != "$want" ]; then
  echo "scripts/install.sh has OPENSANDBOX_CHART_SHA256=$have but charts/opensandbox hashes to $want." >&2
  echo "Run scripts/check-opensandbox-vendor.sh --update." >&2
  exit 1
fi

helm lint "$chart" >/dev/null
rendered="$(helm template opensandbox "$chart" -n opensandbox-system \
  --set opensandbox-node-agent.enabled=true --set ingress-gateway.enabled=true)"
refs="$(printf '%s\n' "$rendered" | grep -o 'sandbox-registry\.cn-zhangjiakou\.cr\.aliyuncs\.com/opensandbox/[^" ]*' | sort -u)"
[ -n "$refs" ] || { echo "no OpenSandbox images found in the rendered chart" >&2; exit 1; }
unpinned="$(printf '%s\n' "$refs" | grep -v '@sha256:[0-9a-f]\{64\}$' || true)"
if [ -n "$unpinned" ]; then
  printf 'OpenSandbox images not pinned by digest:\n%s\n' "$unpinned" >&2
  exit 1
fi
printf 'charts/opensandbox matches install.sh (%s) and pins %s images by digest\n' "$want" "$(printf '%s\n' "$refs" | wc -l | tr -d ' ')"
