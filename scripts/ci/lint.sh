#!/usr/bin/env bash
# fmt is the formatting check that the pre-commit hook (scripts/hooks/pre-commit) also runs.
set -euo pipefail
cd "$(dirname "$0")/../.."

case "${1:-all}" in
  fmt) nixfmt --check flake.nix ;;
  all)
    nixfmt --check flake.nix
    jactionlint
    shellcheck scripts/ci/*.sh scripts/hooks/pre-commit
    ;;
  *) echo "usage: lint.sh [fmt]" >&2; exit 2 ;;
esac
