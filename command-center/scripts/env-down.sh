#!/usr/bin/env bash
# make env-down: stop containers. Keeps volumes and evidence unless PURGE=1.
. "$(dirname "$0")/lib.sh"
guard_not_production
if [ "${PURGE:-0}" = 1 ]; then dc down -v; else dc down; fi
