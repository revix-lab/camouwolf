#!/usr/bin/env bash
# Package the built browser as the app the launcher runs, and prove that app
# answers from CAMOU_CONFIG.
#
# Usage:  bash scripts/package-camouwolf.sh
# Writes $CAMOUWOLF_BUILD_DIR/dist/Camouwolf.app and prints its executable,
# which is what CAMOUWOLF_EXECUTABLE_PATH takes.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=/dev/null
source "$ROOT/browser/upstream.sh"
# shellcheck source=/dev/null
source "$ROOT/browser/scripts/mac-env.sh"

BUILT="$CAMOUWOLF_BUILD_DIR/chromium/src/out/$CAMOUWOLF_OUT/Camouwolf.app"
APP="$CAMOUWOLF_BUILD_DIR/dist/Camouwolf.app"
EXE="$APP/Contents/MacOS/Camouwolf"

[ -x "$BUILT/Contents/MacOS/Camouwolf" ] || {
  echo "!! no build at $BUILT — run browser/scripts/build.sh first." >&2
  exit 1
}

# Copied fresh, so nothing a previous build shipped lingers in the app. -a keeps
# the framework's symlinks as symlinks.
rm -rf "$APP"
mkdir -p "$(dirname "$APP")"
cp -a "$BUILT" "$APP"

# The launcher reads version.json (from Contents/Resources, beside a bundle's
# executable) to decide which milestone the identity claims.
cat > "$APP/Contents/Resources/version.json" <<JSON
{
  "version": "${version}",
  "release": "${release}",
  "milestone": ${milestone},
  "target": "macos",
  "arch": "arm64",
  "product": "chromium"
}
JSON

"$EXE" --version

# A browser that starts but does not answer from CAMOU_CONFIG looks fine and is
# not. Ask for values this Mac never reports natively, and read them back.
PROFILE="$(mktemp -d)"
trap 'rm -rf "$PROFILE"' EXIT
got="$(CAMOU_CONFIG_1='{"navigator.platform":"Win32","navigator.hardwareConcurrency":8}' \
  "$EXE" --headless --use-mock-keychain --user-data-dir="$PROFILE" --dump-dom \
  'data:text/html,<script>document.write(navigator.platform+"/"+navigator.hardwareConcurrency)</script>')"
case "$got" in
  *"Win32/8"*) echo "==> config smoke test ok" ;;
  *) echo "!! the browser did not answer from CAMOU_CONFIG: $got" >&2; exit 1 ;;
esac

echo "==> $EXE"
