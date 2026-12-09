# shellcheck shell=bash
# Sourced by browser/scripts/build.sh, scripts/build-dcodebrowser-incremental.sh
# and scripts/package-dcodebrowser.sh: where the Chromium tree lives and which
# Xcode builds it, defined once so the three cannot drift apart.

# Outside the repository: a worktree's cleanup would take ~120 GB of tree with it.
DCODEBROWSER_BUILD_DIR="${DCODEBROWSER_BUILD_DIR:-$HOME/dcodebrowser-build}"
DCODEBROWSER_OUT="${DCODEBROWSER_OUT:-DCodeBrowser}"

# The build uses the Xcode xcode-select names (or DEVELOPER_DIR), the latest
# stable one, not the SDK the tag's official builds pin. Logged because the SDK a
# binary links against is recorded in it, and changing it rebuilds everything.
show_xcode() {
  echo "    Xcode: $(xcode-select -p) (macOS SDK $(xcrun --sdk macosx --show-sdk-version))"
}
