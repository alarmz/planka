#!/usr/bin/env bash
# make backup: consistent logical DB dump + attachment volume archive of the isolated stack (B0-005).
# Usage: backup.sh <out-dir>. Never writes tokens/env into the backup.
. "$(dirname "$0")/lib.sh"
guard_not_production; load_env
out="${1:?out dir}"; mkdir -p "$out"; umask 077
PGIMG='postgres:16@sha256:1beaa3084eee2676f20a9cd9928f0bf2c5bf674f8e49f81017912183d377c61c'
docker exec "${CC_STACK_NAME}-postgres-1" pg_dump -U postgres -d planka -Fc > "$out/planka.dump"
docker run --rm -v "${CC_STACK_NAME}_planka-data:/d:ro" -v "$(cd "$out" && pwd):/out" "$PGIMG" tar -C /d -cf /out/planka-data.tar .
( cd "$out" && sha256sum planka.dump planka-data.tar > SHA256SUMS )
echo "backup written to $out"
