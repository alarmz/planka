#!/usr/bin/env bash
# ADR-0010 §2: start/stop/status the Engine API container only (never Planka or the DBs), and run one independent
# scheduler pass inside it.   engine-ctl.sh start|stop|status | scheduler-tick --instance X --start-at <unix_ns>
# ADR-0011 §9 (F2-011, isolated stack only): kill (SIGKILL the Engine: API, scheduler, sweeper, Planka drain),
# db-restart (restart engine-db), planka-pause | planka-unpause (freeze Planka to leave outbox events unpublished).
[ "${CC_STAGE:-}" = TRIAL ] || export CC_STAGE=S1   # ADR-0017
. "$(dirname "$0")/lib.sh"
guard_not_production
load_env
ready() { curl -fsS -o /dev/null --max-time 3 "http://127.0.0.1:${CC_ENGINE_PORT}/api/v1/health/ready"; }
case "${1:-}" in
  start)
    dc up -d --no-deps --wait --wait-timeout 180 engine >&2
    for _ in $(seq 1 60); do ready && exit 0; sleep 1; done
    echo "engine did not become ready" >&2; exit 1 ;;
  stop)
    dc stop -t 20 engine >&2 ;;
  kill)
    dc kill -s KILL engine >&2 ;;
  db-restart)
    dc restart -t 10 engine-db >&2
    for _ in $(seq 1 60); do
      [ "$(docker inspect -f '{{.State.Health.Status}}' "$(dc ps -q engine-db)" 2>/dev/null)" = healthy ] && exit 0; sleep 1
    done
    echo "engine-db did not become healthy" >&2; exit 1 ;;
  planka-pause)
    dc pause planka >&2 ;;
  planka-unpause)
    dc unpause planka >&2 ;;
  status)
    if ready; then echo '{"engine":"up"}'; else echo '{"engine":"down"}'; fi ;;
  scheduler-tick)
    shift
    dc exec -T engine python -m cc_engine.scheduler tick "$@" ;;
  *) echo "usage: engine-ctl.sh start|stop|status|kill|db-restart|planka-pause|planka-unpause|scheduler-tick --instance X --start-at NS" >&2; exit 64 ;;
esac
