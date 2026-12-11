#!/usr/bin/env bash
# make restore: restore a backup into a NEW isolated stack (fresh volumes, different port) (B0-005).
# Restored environments start quarantined: CC_DISPATCH_ENABLED=false marker; no engine/runner is started.
# Usage: restore.sh <backup-dir> <stack-name> <port>
set -euo pipefail
src="${1:?backup dir}"; export CC_STACK_NAME="${2:?stack}"; export CC_PLANKA_PORT="${3:?port}"
. "$(dirname "$0")/lib.sh"
guard_not_production
PGIMG='postgres:16@sha256:1beaa3084eee2676f20a9cd9928f0bf2c5bf674f8e49f81017912183d377c61c'
( cd "$src" && sha256sum -c --quiet SHA256SUMS )
SRC_ENV="${CC_SRC_ENV:-$ENV_FILE}"   # the env of the stage being backed up (lib.sh, CC_STAGE)
# B0-005 scope is the Planka baseline (app DB + attachment volume); Engine DB restore is covered by a later-stage case.
COMPOSE_FILE="$CC_ROOT/deploy/s0/compose.yml"
ENV_FILE="$STATE_DIR/$CC_STACK_NAME.env"
umask 077
grep -E '^(CC_SECRET_KEY|CC_ADMIN_EMAIL|CC_ADMIN_PASSWORD)=' "$SRC_ENV" > "$ENV_FILE"
{ echo "CC_STACK_NAME=$CC_STACK_NAME"; echo "CC_PLANKA_PORT=$CC_PLANKA_PORT"; echo "CC_DISPATCH_ENABLED=false"; echo "CC_RESTORED_FROM=$(basename "$src")"; } >> "$ENV_FILE"
# Restore only into FRESH volumes: extracting over a leftover volume silently mixes in stale files (found by S1 run 7690ec32).
for v in "${CC_STACK_NAME}_planka-data" "${CC_STACK_NAME}_db-data"; do
  docker volume inspect "$v" >/dev/null 2>&1 && { echo "target volume $v already exists; refusing (restore needs fresh volumes)" >&2; exit 6; }
done
dc up -d --wait postgres
docker exec -i "${CC_STACK_NAME}-postgres-1" pg_restore -U postgres -d planka --no-owner --exit-on-error < "$src/planka.dump"
docker volume create "${CC_STACK_NAME}_planka-data" >/dev/null
docker run --rm -v "${CC_STACK_NAME}_planka-data:/d" -v "$(cd "$src" && pwd):/in:ro" "$PGIMG" sh -c 'tar -C /d -xf /in/planka-data.tar && chown -R 1000:1000 /d'
dc up -d --wait
wait_healthy 240
echo "restored into stack $CC_STACK_NAME on port $CC_PLANKA_PORT (dispatch disabled)"
