#!/usr/bin/env bash
# ADR-0010 §2: start/stop/status a REAL runner worker process (python -m cc_runner.worker) for one agent identity.
# S1 runs it as the invoking user with the fake provider CLI; per-account systemd units arrive in S2 (D-03/D-06).
#   runner-ctl.sh start --agent-id ID --token-file F --scenario S [--barrier F] [--dialect claude|codex] [--fake-trace F]
#   runner-ctl.sh stop --agent-id ID      runner-ctl.sh status --agent-id ID   -> {"runner":"up|down","pid":N}
export CC_STAGE=S1
. "$(dirname "$0")/lib.sh"
guard_not_production
load_env
action="${1:-}"; shift || true
agent=""; token=""; scenario="success"; barrier=""; dialect="claude"; trace=""
while [ $# -gt 0 ]; do
  case "$1" in
    --agent-id) agent="$2"; shift 2 ;;
    --token-file) token="$2"; shift 2 ;;
    --scenario) scenario="$2"; shift 2 ;;
    --barrier) barrier="$2"; shift 2 ;;
    --dialect) dialect="$2"; shift 2 ;;
    --fake-trace) trace="$2"; shift 2 ;;
    *) echo "unknown argument $1" >&2; exit 64 ;;
  esac
done
[[ "$agent" =~ ^[0-9a-f-]{36}$ ]] || { echo "--agent-id must be a UUID" >&2; exit 64; }
RDIR="$STATE_DIR/runners"; mkdir -p "$RDIR"; chmod 700 "$RDIR"
pidf="$RDIR/$agent.pid"; logf="$RDIR/$agent.log"
alive() { [ -f "$pidf" ] && kill -0 "$(cat "$pidf")" 2>/dev/null; }
case "$action" in
  start)
    [ -f "$token" ] || { echo "--token-file missing" >&2; exit 64; }
    alive && { echo "runner for $agent already running" >&2; exit 1; }
    args=(--engine-url "$CC_ENGINE_URL" --agent-id "$agent" --token-file "$token" --scenario "$scenario" --dialect "$dialect"
          --provider "$CC_ROOT/tests/fixtures/fake_provider/fake_cli.py" --raw-dir "$RDIR/raw-$agent")
    [ -n "$barrier" ] && args+=(--barrier "$barrier")
    [ -n "$trace" ] && args+=(--fake-trace "$trace")
    # Only what the runner needs: no stack secrets in its environment (it reads its own token from the 0600 file).
    env -i PATH="/usr/bin:/bin" LANG=C.UTF-8 TZ=UTC PYTHONPATH="$CC_ROOT/runner" \
      setsid "$CC_ROOT/.venv/bin/python" -m cc_runner.worker "${args[@]}" >>"$logf" 2>&1 < /dev/null &
    echo $! > "$pidf"
    sleep 0.5
    alive || { echo "runner exited immediately; see $logf" >&2; exit 1; }
    echo "{\"runner\":\"up\",\"pid\":$(cat "$pidf")}" ;;
  stop)
    if alive; then
      pid="$(cat "$pidf")"; kill -TERM "$pid"
      for _ in $(seq 1 40); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
      kill -0 "$pid" 2>/dev/null && kill -KILL "$pid"
    fi
    rm -f "$pidf"
    bash "$CC_ROOT/scripts/engine-admin.sh" agent-state --agent-id "$agent" --state offline >/dev/null
    echo '{"runner":"down","pid":null}' ;;
  status)
    if alive; then echo "{\"runner\":\"up\",\"pid\":$(cat "$pidf")}"; else echo '{"runner":"down","pid":null}'; fi ;;
  *) echo "usage: runner-ctl.sh start|stop|status ..." >&2; exit 64 ;;
esac
