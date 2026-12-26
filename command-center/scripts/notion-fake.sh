#!/usr/bin/env bash
# ADR-0025 §3: the local stand-in for the Notion API of the ccs1 test stack (never the real API, never a production stack).
#   notion-fake.sh up      start it and restart the Engine pointed at it; prints what the tests need in their environment
#   notion-fake.sh down    stop it and restart the Engine without it
#   notion-fake.sh env     print the test environment again
[ "${CC_STAGE:-}" = S1 ] || export CC_STAGE=S1
. "$(dirname "$0")/lib.sh"
guard_not_production
load_env
set -euo pipefail
s1_test_stack || { echo "notion-fake: only for the ccs1 test stack" >&2; exit 3; }
F="$STATE_DIR/notion-fake.env"; PORT=47290
show() { echo "export CC_NOTION_API_BASE=http://127.0.0.1:$PORT CC_SECRETS_DIR=$CC_SECRETS_HOST_DIR"; }
case "${1:-}" in
  up)   (umask 077; echo "CC_NOTION_FAKE_PORT=$PORT" > "$F")
        dc up -d --wait notion-fake engine >/dev/null
        show ;;
  down) [ -f "$F" ] && { dc rm -sf notion-fake >/dev/null; rm -f "$F"; }
        dc up -d --wait engine >/dev/null
        echo "notion-fake: down" ;;
  env)  [ -f "$F" ] || { echo "notion-fake: not up" >&2; exit 1; }; show ;;
  *) echo "usage: notion-fake.sh up|down|env" >&2; exit 64 ;;
esac
