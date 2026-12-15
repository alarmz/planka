#!/usr/bin/env bash
# Restart DB and app of the isolated stack (B0-002). Test harness only.
. "$(dirname "$0")/lib.sh"
guard_not_production; load_env
dc restart postgres
dc restart planka
dc up -d --wait >/dev/null
wait_healthy 240
