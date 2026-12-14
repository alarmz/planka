#!/usr/bin/env bash
# ADR-0010 §2 / ADR-0011 §8, §10: start/stop/status a REAL runner worker process (python -m cc_runner.worker) for one agent
# identity, optionally behind its own partition proxy. Runs as the invoking user with the fake provider CLI until per-account
# units exist (D-03/D-06, ADR-0011 §12).
#   runner-ctl.sh start --agent-id ID --token-file F --scenario S [--barrier F] [--dialect claude|codex] [--fake-trace F]
#                       [--via-proxy] [--fake-env CC_FAKE_X=V]... [--grace-s N]
#   runner-ctl.sh stop|status|partition|heal --agent-id ID
#   runner-ctl.sh stop-all                              (every runner started here; used by run-suite)
#   runner-ctl.sh exec-as --agent-id ID -- CMD...      (F2-012; needs the agent's own Unix account)
# status -> {"runner":"up|down","pid":N,"provider_pids":[...]}
[ "${CC_STAGE:-}" = TRIAL ] || export CC_STAGE=S1   # ADR-0017
. "$(dirname "$0")/lib.sh"
guard_not_production
load_env
action="${1:-}"; shift || true
agent=""; token=""; scenario="success"; barrier=""; dialect="claude"; trace=""; proxy=0; grace=""; fake_env=()
while [ $# -gt 0 ]; do
  case "$1" in
    --agent-id) agent="$2"; shift 2 ;;
    --token-file) token="$2"; shift 2 ;;
    --scenario) scenario="$2"; shift 2 ;;
    --barrier) barrier="$2"; shift 2 ;;
    --dialect) dialect="$2"; shift 2 ;;
    --fake-trace) trace="$2"; shift 2 ;;
    --via-proxy) proxy=1; shift ;;
    --grace-s) [[ "$2" =~ ^[0-9]+([.][0-9]+)?$ ]] || { echo "--grace-s must be a number" >&2; exit 64; }; grace="$2"; shift 2 ;;
    --fake-env) [[ "$2" =~ ^CC_FAKE_[A-Z_]+=[A-Za-z0-9._:/-]*$ ]] || { echo "--fake-env accepts CC_FAKE_*=value only" >&2; exit 64; }
                fake_env+=("$2"); shift 2 ;;
    --) shift; break ;;
    *) echo "unknown argument $1" >&2; exit 64 ;;
  esac
done
[ "$action" = stop-all ] || [[ "$agent" =~ ^[0-9a-f-]{36}$ ]] || { echo "--agent-id must be a UUID" >&2; exit 64; }
RDIR="$STATE_DIR/runners"; mkdir -p "$RDIR"; chmod 700 "$RDIR"
pidf="$RDIR/$agent.pid"; logf="$RDIR/$agent.log"
pxpid="$RDIR/$agent.proxy.pid"; pxport="$RDIR/$agent.proxy.port"; block="$RDIR/$agent.partitioned"
alive() { [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }
# provider processes = children of the runner worker (each provider leads its own session/process group)
provider_pids() { alive "$pidf" && pgrep -P "$(cat "$pidf")" | paste -sd, - || true; }
stop_pid() {
  local f="$1"; alive "$f" || { rm -f "$f"; return 0; }
  local pid; pid="$(cat "$f")"; kill -TERM "$pid"
  for _ in $(seq 1 60); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  kill -0 "$pid" 2>/dev/null && kill -KILL "$pid"
  rm -f "$f"
}
# stop-all: every runner/proxy this script started (pid files under .state/runners). run-suite calls it after each run so a
# test that timed out (Playwright does not await its finally) cannot leak a runner into later runs (S3 run 36d68238).
if [ "$action" = stop-all ]; then
  n=0
  for f in "$RDIR"/*.pid; do [ -e "$f" ] || continue; alive "$f" && n=$((n + 1)); stop_pid "$f"; done
  rm -f "$RDIR"/*.partitioned "$RDIR"/*.proxy.port
  echo "{\"stopped\":$n}"; exit 0
fi
case "$action" in
  start)
    [ -f "$token" ] || { echo "--token-file missing" >&2; exit 64; }
    alive "$pidf" && { echo "runner for $agent already running" >&2; exit 1; }
    url="$CC_ENGINE_URL"; rm -f "$block"
    if [ "$proxy" = 1 ]; then   # a real TCP hop we can cut (ADR-0011 §8); loopback only
      rm -f "$pxport"
      setsid "$CC_ROOT/.venv/bin/python" "$CC_ROOT/tests/fixtures/netproxy/netproxy.py" --target "127.0.0.1:$CC_ENGINE_PORT" \
        --port-file "$pxport" --block-file "$block" >>"$RDIR/$agent.proxy.log" 2>&1 < /dev/null &
      echo $! > "$pxpid"
      for _ in $(seq 1 50); do [ -s "$pxport" ] && break; sleep 0.1; done
      [ -s "$pxport" ] || { echo "partition proxy did not start" >&2; exit 1; }
      url="http://127.0.0.1:$(cat "$pxport")"
    fi
    args=(--engine-url "$url" --agent-id "$agent" --token-file "$token" --scenario "$scenario" --dialect "$dialect"
          --provider "$CC_ROOT/tests/fixtures/fake_provider/fake_cli.py" --raw-dir "$RDIR/raw-$agent")
    [ -n "$barrier" ] && args+=(--barrier "$barrier")
    [ -n "$trace" ] && args+=(--fake-trace "$trace")
    [ -n "$grace" ] && args+=(--grace-s "$grace")
    for kv in "${fake_env[@]}"; do args+=(--fake-env "$kv"); done
    # Only what the runner needs: no stack secrets in its environment (it reads its own token from the 0600 file).
    env -i PATH="/usr/bin:/bin" LANG=C.UTF-8 TZ=UTC PYTHONPATH="$CC_ROOT/runner" \
      setsid "$CC_ROOT/.venv/bin/python" -m cc_runner.worker "${args[@]}" >>"$logf" 2>&1 < /dev/null &
    echo $! > "$pidf"
    sleep 0.5
    alive "$pidf" || { echo "runner exited immediately; see $logf" >&2; exit 1; }
    echo "{\"runner\":\"up\",\"pid\":$(cat "$pidf")}" ;;
  stop)
    stop_pid "$pidf"
    stop_pid "$pxpid"; rm -f "$block" "$pxport"
    bash "$CC_ROOT/scripts/engine-admin.sh" agent-state --agent-id "$agent" --state offline >/dev/null
    echo '{"runner":"down","pid":null}' ;;
  status)
    if alive "$pidf"; then echo "{\"runner\":\"up\",\"pid\":$(cat "$pidf"),\"provider_pids\":[$(provider_pids)]}"
    else echo '{"runner":"down","pid":null,"provider_pids":[]}'; fi ;;
  partition)
    alive "$pxpid" || { echo "runner $agent was not started with --via-proxy" >&2; exit 1; }
    touch "$block"; sleep 0.5; echo '{"partitioned":true}' ;;
  heal)
    rm -f "$block"; sleep 0.5; echo '{"partitioned":false}' ;;
  exec-as)
    # Per-account execution needs the dedicated Unix accounts and admin-installed units (D-03/D-06). Never emulated with
    # the invoking user's own account, and never via sudo.
    echo "exec-as unavailable: per-account runner units are not provisioned (decisions D-03/D-06)" >&2; exit 2 ;;
  *) echo "usage: runner-ctl.sh start|stop|status|partition|heal|exec-as ..." >&2; exit 64 ;;
esac
