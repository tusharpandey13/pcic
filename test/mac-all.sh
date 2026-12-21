#!/usr/bin/env bash
# The offline suite (type check plus every test/*.test.ts, with the temp-dir leak check) for the Mac job runner (node is not on PATH there):
#   mac-job -t 900 --put <this checkout> pcic -- bash test/mac-all.sh
set -euo pipefail
cd "$(dirname "$0")/.."
nix shell nixpkgs#nodejs_24 nixpkgs#git --command bash -c '
  set -euo pipefail
  node --version
  npm ci --no-audit --no-fund --loglevel=error
  npm test
'
