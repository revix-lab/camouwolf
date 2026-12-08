#!/usr/bin/env bash
# The GN args: browser/args.gn, then the macOS and arm64 fragments from
# browser/args/. Every build reads them here.
#
# Usage:  bash browser/scripts/gn-args.sh
set -euo pipefail
ARGS="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cat "$ARGS/args.gn" "$ARGS/args/macos.gn" "$ARGS/args/arm64.gn"
