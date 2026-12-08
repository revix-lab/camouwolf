# shellcheck shell=bash
# Sourced by browser/scripts/build.sh, scripts/build-camouwolf-incremental.sh
# and scripts/package-camouwolf.sh: where the Chromium tree lives and which
# Xcode builds it, defined once so the three cannot drift apart.

# Outside the repository: a worktree's cleanup would take ~120 GB of tree with it.
CAMOUWOLF_BUILD_DIR="${CAMOUWOLF_BUILD_DIR:-$HOME/camouwolf-build}"
CAMOUWOLF_OUT="${CAMOUWOLF_OUT:-Camouwolf}"

# The build uses the Xcode xcode-select names (or DEVELOPER_DIR), the latest
# stable one, not the SDK the tag's official builds pin. Logged because the SDK a
# binary links against is recorded in it, and changing it rebuilds everything.
show_xcode() {
  echo "    Xcode: $(xcode-select -p) (macOS SDK $(xcrun --sdk macosx --show-sdk-version))"
}
