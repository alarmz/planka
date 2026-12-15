#!/usr/bin/env bash
# ADR-0013 §1: READ-ONLY look into a project's bare repo inside the Engine container (the broker is the only writer).
# Tests use it to check the merge independently of the Engine API: main SHA, trees, parents, files.
#   git-inspect.sh PROJECT_UUID rev-parse|ls-tree|rev-list|cat-file|show|for-each-ref ARGS...
[ "${CC_STAGE:-}" = TRIAL ] || export CC_STAGE=S1   # ADR-0017
. "$(dirname "$0")/lib.sh"
guard_not_production
load_env
pid="${1:-}"; sub="${2:-}"
[[ "$pid" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || { echo "project id must be a UUID" >&2; exit 64; }
case "$sub" in rev-parse|ls-tree|rev-list|cat-file|show|for-each-ref) ;; *) echo "read-only subcommands only" >&2; exit 64 ;; esac
shift 2
for a in "$@"; do case "$a" in --output*|-o|--exec*|--upload-pack*|--ext-diff|--textconv) echo "option $a refused" >&2; exit 64 ;; esac; done
exec docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T \
  -e GIT_CONFIG_NOSYSTEM=1 -e GIT_CONFIG_GLOBAL=/dev/null -e HOME=/tmp \
  engine git -C "/data/git/$pid.git" "$sub" "$@"
