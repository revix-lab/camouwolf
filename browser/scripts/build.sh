#!/usr/bin/env bash
# Full DCodeBrowser browser build on the Apple Silicon Mac it runs on: depot_tools,
# sync to the pinned tag, apply the patch series, configure, compile.
#
# Usage:  bash browser/scripts/build.sh
#   then  bash scripts/package-dcodebrowser.sh   (the app the launcher runs)
#
# Needs ~120 GB free and, cold, several hours. Warm rebuilds after a patch edit
# are ~10-20 min (see scripts/build-dcodebrowser-incremental.sh).
#
# Env:
#   DCODEBROWSER_BUILD_DIR  where the checkout lives (default ~/dcodebrowser-build;
#                        browser/scripts/mac-env.sh)
#   DCODEBROWSER_OUT        the out/ directory name (default DCodeBrowser)
#   CHROMIUM_VERSION     override the pin in browser/upstream.sh
#   DEVELOPER_DIR        the Xcode to build with (default: the one xcode-select names)
#
# Resource caps — for building on a machine that is doing something else:
#   DCODEBROWSER_NINJA_JOBS  cap ninja parallelism (default: all cores)
#   DCODEBROWSER_NICE=1      run the compile under `nice -n 19`
#   DCODEBROWSER_START_FREE_GB refuse to start with less free than this (default 130)
#   DCODEBROWSER_MIN_FREE_GB abort if free space on the work volume drops below this
#                     (default 40). A Chromium link that runs the disk to zero
#                     takes everything else on the machine down with it, so
#                     this is checked continuously, not just at startup.
#
# Network:
#   DCODEBROWSER_RATE_LIMIT_MB  cap the whole sync's download speed, in MB/s.
#                     gclient, git, cipd and gsutil have no limit of their own;
#                     this routes them through browser/scripts/ratecap-proxy.py.
#   DCODEBROWSER_SYNC_JOBS  gclient sync parallelism (default 16)
#
# Stages:
#   DCODEBROWSER_STAGES  space-separated subset of "sync patch build" (default:
#                     all three). "sync" alone prepares a checkout while the
#                     patch series is still being worked on.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=/dev/null
source "$REPO/browser/upstream.sh"
# shellcheck source=/dev/null
source "$REPO/browser/scripts/mac-env.sh"

if [ "$(uname -s)/$(uname -m)" != Darwin/arm64 ]; then
  echo "!! DCodeBrowser builds on an Apple Silicon Mac, not $(uname -s)/$(uname -m)." >&2
  exit 2
fi

WORK="$DCODEBROWSER_BUILD_DIR"
VER="${CHROMIUM_VERSION:-$version}"
OUT="$DCODEBROWSER_OUT"
mkdir -p "$WORK"

# ------------------------------------------------------------- resource caps
NPROC="$(sysctl -n hw.ncpu)"
JOBS="${DCODEBROWSER_NINJA_JOBS:-$NPROC}"
MIN_FREE_GB="${DCODEBROWSER_MIN_FREE_GB:-40}"
START_FREE_GB="${DCODEBROWSER_START_FREE_GB:-130}"

# nice is applied to the COMPILE only, not to the sync. `gclient sync` is
# network-bound; niceing it just makes the slowest phase slower.
NICE=()
[ "${DCODEBROWSER_NICE:-0}" = 1 ] && NICE=(nice -n 19)

free_gb() { df -g "$WORK" | awk 'NR == 2 { print $4 }'; }

# The startup check. Cold, a Chromium checkout plus an official build lands
# around 100-120 GB, so refuse rather than discover it three hours in.
AVAIL="$(free_gb)"
if [ "$AVAIL" -lt "$START_FREE_GB" ]; then
  echo "!! only ${AVAIL}G free on $(df "$WORK" | awk 'NR == 2 { print $NF }')." >&2
  echo "   A cold Chromium checkout + official build needs ~120G." >&2
  echo "   Point DCODEBROWSER_BUILD_DIR at a bigger volume." >&2
  exit 1
fi

echo "==> DCodeBrowser $release | Chromium $VER | macOS arm64 | out/$OUT | $WORK"
echo "    ${JOBS}/${NPROC} jobs${NICE:+ | niced} | ${AVAIL}G free | abort below ${MIN_FREE_GB}G"

# ----------------------------------------------------------- disk watchdog
# Runs for the life of the build. ninja will happily fill a disk and then fail
# with a link error that says nothing about space. This kills the build while
# there is still room to clean up, and says why.
watchdog() {
  while :; do
    sleep 60
    local now; now="$(free_gb)"
    if [ "$now" -lt "$MIN_FREE_GB" ]; then
      echo "!! DISK WATCHDOG: ${now}G free (< ${MIN_FREE_GB}G) — killing the build." >&2
      pkill -P $$ -f 'ninja|autoninja|clang' 2>/dev/null
      kill -TERM $$ 2>/dev/null
      return
    fi
  done
}
watchdog &
WATCHDOG_PID=$!
trap 'kill "$WATCHDOG_PID" 2>/dev/null || true' EXIT

STAGES=" ${DCODEBROWSER_STAGES:-sync patch build} "
stage() { case "$STAGES" in *" $1 "*) return 0 ;; esac; return 1; }

# ----------------------------------------------------------------- rate limit
if [ -n "${DCODEBROWSER_RATE_LIMIT_MB:-}" ] && stage sync; then
  PORT_FILE="$WORK/ratecap-port.$$"
  rm -f "$PORT_FILE"
  python3 "$REPO/browser/scripts/ratecap-proxy.py" \
    --mb-per-s "$DCODEBROWSER_RATE_LIMIT_MB" --port-file "$PORT_FILE" &
  RATECAP_PID=$!
  trap 'kill "$WATCHDOG_PID" "$RATECAP_PID" 2>/dev/null || true; rm -f "$PORT_FILE"' EXIT
  for _ in $(seq 50); do [ -s "$PORT_FILE" ] && break; sleep 0.1; done
  [ -s "$PORT_FILE" ] || { echo "!! the rate-limit proxy did not start" >&2; exit 1; }
  export https_proxy="http://127.0.0.1:$(cat "$PORT_FILE")"
  export http_proxy="$https_proxy" HTTPS_PROXY="$https_proxy" HTTP_PROXY="$https_proxy"
  export no_proxy="localhost,127.0.0.1" NO_PROXY="localhost,127.0.0.1"
  echo "    downloads capped at ${DCODEBROWSER_RATE_LIMIT_MB} MB/s"
fi

# ---------------------------------------------------------------- depot_tools
if [ ! -d "$WORK/depot_tools" ]; then
  git clone --depth 1 \
    https://chromium.googlesource.com/chromium/tools/depot_tools.git \
    "$WORK/depot_tools"
fi
export PATH="$WORK/depot_tools:$PATH"

# depot_tools vendors its own Python and CIPD binaries, and several of its
# wrappers — `gn` among them — refuse to run until that has happened, with:
#
#   python3_bin_reldir.txt not found. need to initialize depot_tools by
#   running gclient, update_depot_tools or ensure_bootstrap.
#
# DEPOT_TOOLS_UPDATE=0 suppresses exactly the step that creates it, so setting
# the pin before the first bootstrap gets you a sync that works followed by a
# `gn gen` that dies. Bootstrap explicitly, then pin: an auto-updating
# toolchain means two builds of the same Chromium tag can use different
# depot_tools, which is the opposite of what a reproducible build wants.
if [ ! -f "$WORK/depot_tools/python3_bin_reldir.txt" ]; then
  echo "--> bootstrapping depot_tools (one-time)"
  ( cd "$WORK/depot_tools" && ./ensure_bootstrap )
fi
export DEPOT_TOOLS_UPDATE=0

# ------------------------------------------------------------- fetch and sync
if [ ! -d "$WORK/chromium/src" ]; then
  mkdir -p "$WORK/chromium"
  ( cd "$WORK/chromium" && fetch --nohooks --no-history chromium )
fi
cd "$WORK/chromium/src"

if stage sync; then

# `git checkout -f` before syncing: it also discards a previous run's applied
# patches, which is what makes a rebuild reproducible rather than cumulative.
git fetch --depth 1 origin "refs/tags/$VER:refs/tags/$VER"
git checkout -f "tags/$VER"
rm -f .dcodebrowser-patched

# `-j` capped deliberately. gclient defaults to one job per core, and Chromium's
# DEPS has ~350 entries — that means hundreds of concurrent git fetches against
# chromium.googlesource.com, which gets the host rate-limited: a cold sync once
# died on `HTTP 429` after ~40 minutes and 43 GB. A lower parallelism is both
# faster (no backoff tail) and kinder to a shared network.
#
# The retry loop exists because a 429 is TRANSIENT and a sync failure otherwise
# throws away the whole run. gclient sync is incremental — already-fetched repos
# are kept — so each attempt resumes rather than restarting, and the backoff
# halves parallelism each time to climb back under whatever limit was tripped.
SYNC_JOBS="${DCODEBROWSER_SYNC_JOBS:-16}"
SYNC_OK=0
for attempt in 1 2 3 4; do
  echo "--> gclient sync (attempt $attempt, -j $SYNC_JOBS)"
  if gclient sync -D --no-history --with_branch_heads --reset -j "$SYNC_JOBS"; then
    SYNC_OK=1
    break
  fi
  if [ "$attempt" -lt 4 ]; then
    SYNC_JOBS=$(( SYNC_JOBS / 2 )); [ "$SYNC_JOBS" -lt 1 ] && SYNC_JOBS=1
    BACKOFF=$(( attempt * 120 ))
    echo "!! sync failed — retrying in ${BACKOFF}s at -j ${SYNC_JOBS}" >&2
    echo "   (a 429 from googlesource is the usual cause and clears on its own)" >&2
    sleep "$BACKOFF"
  fi
done
if [ "$SYNC_OK" != 1 ]; then
  echo "!! gclient sync failed after 4 attempts — not a transient throttle." >&2
  exit 1
fi
fi  # sync

# ------------------------------------------------------------------- patch it
stage patch && bash "$REPO/browser/scripts/apply-patches.sh" "$WORK/chromium/src" --force

# ------------------------------------------------------------ configure, build
stage build || { echo "==> stages done:$STAGES"; exit 0; }

show_xcode
GN_ARGS="$(bash "$REPO/browser/scripts/gn-args.sh")"
gn gen "out/$OUT" --args="$GN_ARGS"

# `ninja -j`, not `autoninja`. autoninja recomputes its own job count from the
# machine, which silently overrides the cap — the whole point of
# DCODEBROWSER_NINJA_JOBS on a machine that is doing something else.
"${NICE[@]}" ninja -C "out/$OUT" -j "$JOBS" chrome

echo "==> built $PWD/out/$OUT/DCodeBrowser.app"
echo "    package and smoke-test it: bash scripts/package-dcodebrowser.sh"
