#!/usr/bin/env bash
# ADR-0010 §2: start/stop/status the Engine API container only (never Planka or the DBs), and run one independent
# scheduler pass inside it.   engine-ctl.sh start|stop|status | scheduler-tick --instance X --start-at <unix_ns>
export CC_STAGE=S1
. "$(dirname "$0")/lib.sh"
guard_not_production
load_env
ready() { curl -fsS -o /dev/null --max-time 3 "http://127.0.0.1:${CC_ENGINE_PORT}/api/v1/health/ready"; }
case "${1:-}" in
  start)
    dc up -d --wait --wait-timeout 180 engine >&2
    for _ in $(seq 1 60); do ready && exit 0; sleep 1; done
    echo "engine did not become ready" >&2; exit 1 ;;
  stop)
    dc stop -t 20 engine >&2 ;;
  status)
    if ready; then echo '{"engine":"up"}'; else echo '{"engine":"down"}'; fi ;;
  scheduler-tick)
    shift
    dc exec -T engine python -m cc_engine.scheduler tick "$@" ;;
  *) echo "usage: engine-ctl.sh start|stop|status|scheduler-tick --instance X --start-at NS" >&2; exit 64 ;;
esac
