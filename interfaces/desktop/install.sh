#!/bin/bash
# Builds the desktop app from this checkout and installs it on this Mac.
set -euo pipefail

if [[ $(uname -s) != Darwin ]]; then
  echo "The desktop app runs only on macOS." >&2
  exit 1
fi

apps=${MOYAI_INSTALL_DIR:-/Applications}
if [[ ! -d "$apps" || ! -w "$apps" ]]; then
  echo "Cannot write to $apps. Set MOYAI_INSTALL_DIR to a folder you own, such as ~/Applications." >&2
  exit 1
fi
apps=$(cd "$apps" && pwd -P)
app="$apps/Moyai.app"
backup="$apps/.Moyai.previous.app"
cd "$(dirname "$0")"

require_quit() {
  if ps -axwwo comm= | grep -Fx -- "$app/Contents/MacOS/Moyai" >/dev/null; then
    echo "Quit Moyai with Cmd+Q, then run this again." >&2
    exit 1
  fi
}

restore() {
  if [[ -e "$backup" ]]; then
    rm -rf "$app"
    mv "$backup" "$app"
  fi
}

exec 9<"$apps"
if ! perl -MFcntl=:flock -e 'open(my $dir, "<&=", 9) or die $!; exit !flock($dir, LOCK_EX | LOCK_NB)'; then
  echo "Another install to $apps is running. Wait for it to finish." >&2
  exit 1
fi
require_quit

case $(uname -m) in
  arm64) arch=arm64 built=release/mac-arm64/Moyai.app ;;
  *) arch=x64 built=release/mac/Moyai.app ;;
esac

npm ci --no-audit --no-fund
rm -rf "$built"
CSC_IDENTITY_AUTO_DISCOVERY=false npm run package -- --mac dir "--$arch" -c.mac.identity=-
codesign --verify --deep --strict "$built"

require_quit
trap restore EXIT
restore
if [[ -e "$app" ]]; then mv "$app" "$backup"; fi
mv "$built" "$app"
trap - EXIT
rm -rf "$backup"

echo "Installed $app"
open "$app"
