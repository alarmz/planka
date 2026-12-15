#!/usr/bin/env bash
# ADR-0010 §2: host-side Engine administration (python -m cc_engine.admin). Prints one JSON line; never prints secrets.
[ "${CC_STAGE:-}" = TRIAL ] || export CC_STAGE=S1   # ADR-0017: the trial stack has its own env; everything else is S1
. "$(dirname "$0")/lib.sh"
guard_not_production
load_env
export CC_ENV_FILE="$ENV_FILE"
export CC_ENGINE_DB_DSN="postgresql://cc_engine:${CC_ENGINE_DB_PASSWORD}@127.0.0.1:${CC_ENGINE_DB_PORT}/cc_engine"
export PYTHONPATH="$CC_ROOT/engine:$CC_ROOT/tools"
export CC_EVIDENCE_STORE="$CC_EVIDENCE_DIR"   # ADR-0016 §2: the store the engine mounts read-only
exec "$CC_ROOT/.venv/bin/python" -m cc_engine.admin "$@"
