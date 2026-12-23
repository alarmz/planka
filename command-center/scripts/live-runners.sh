#!/usr/bin/env bash
# ADR-0027: run a LIVE runner (the real claude / codex CLI) under each agent's own Unix account, started by the
# administrator with `sudo -n -u <account>` (owner decision 2026-12-21: trial start mode, no systemd units yet).
#
#   live-runners.sh install                        copy the runner code to the shared read-only location
#   live-runners.sh start  --project-id ID [--project-id ID]... [--users "claude-ai01 codex-ai01"]
#   live-runners.sh restart [--users "..."]       same agent identity, new process (after install)
#   live-runners.sh stop   [--users "..."]         stops exactly the recorded runner pids
#   live-runners.sh status [--users "..."]         one JSON line per account
#   live-runners.sh boot                           what runs after a reboot: start the stack's containers, wait for the
#                                                  Engine, restart the runners (same identities)
#   live-runners.sh install-boot | remove-boot | boot-status    the @reboot line in this user's crontab
#
# Each start registers a fresh agent identity (dev + review + validation) for the given projects and disables the
# account's previous one. The runner token is written into the account's own HOME (0600) and never printed.
[ "${CC_STAGE:-}" = TRIAL ] || export CC_STAGE=S1
. "$(dirname "$0")/lib.sh"
guard_not_production
load_env
set -euo pipefail
ALL_USERS="claude-ai01 claude-ai02 claude-mis claude-alarmchang codex-ai01 codex-ai02 codex-mis codex-alarmchang"
SHARED="${CC_LIVE_SHARED:-/home/cc-dev-shared}"
CODE="$SHARED/cc-runner"
PY="${CC_LIVE_PYTHON:-$(ls "$SHARED"/python/*/bin/python3 2>/dev/null | head -1)}"
BOOT_MARK="# cc-live-runners-boot"
LDIR="$STATE_DIR/live"; mkdir -p "$LDIR"; chmod 700 "$LDIR"
action="${1:-}"; shift || true
users="$ALL_USERS"; projects=()
while [ $# -gt 0 ]; do
  case "$1" in
    --users) users="$2"; shift 2 ;;
    --project-id) [[ "$2" =~ ^[0-9a-f-]{36}$ ]] || { echo "--project-id must be a UUID" >&2; exit 64; }; projects+=("$2"); shift 2 ;;
    *) echo "unknown argument $1" >&2; exit 64 ;;
  esac
done
for u in $users; do case " $ALL_USERS " in *" $u "*) ;; *) echo "not an agent account: $u" >&2; exit 64 ;; esac; done
as() { local u="$1"; shift; sudo -n -u "$u" -H bash -lc "$*" < /dev/null; }
# the recorded pid, only while it still is this account's runner (never a recycled pid)
runner_pid() { as "$1" 'p=$(cat ~/.cc-runner/runner.pid 2>/dev/null) && [ -n "$p" ] && [ -r /proc/$p/cmdline ] && tr "\0" " " < /proc/$p/cmdline | grep -q "python3 -m cc_runner.worker " 2>/dev/null && echo $p' || true; }

launch() {  # launch USER AGENT_ID
  local u="$1" aid="$2" prov=claude pid; case "$u" in codex-*) prov=codex ;; esac
  # `;` not `&&`: the background job must be the runner itself, so that $! is its pid and nothing else keeps our stdout open
  as "$u" "cd ~/.cc-runner || exit 1; PYTHONPATH=$CODE nohup $PY -m cc_runner.worker --engine-url $CC_ENGINE_URL --agent-id $aid \
           --token-file \$HOME/.cc-runner/token --provider-kind live --dialect $prov --raw-dir \$HOME/.cc-runner/raw \
           >> runner.log 2>&1 < /dev/null & echo \$! > ~/.cc-runner/runner.pid"
  sleep 1
  pid="$(runner_pid "$u")"
  echo "{\"user\":\"$u\",\"agent_id\":\"$aid\",\"runner\":\"$([ -n "$pid" ] && echo up || echo down)\",\"pid\":${pid:-null}}"
}

case "$action" in
  install)
    [ -x "$PY" ] || { echo "no shared python at $SHARED/python" >&2; exit 1; }
    mkdir -p "$CODE"; rm -rf "$CODE/cc_runner"; cp -r "$CC_ROOT/runner/cc_runner" "$CODE/cc_runner"
    find "$CODE" -name __pycache__ -prune -exec rm -rf {} +
    git -C "$CC_ROOT" rev-parse HEAD > "$CODE/VERSION"; chmod -R a+rX "$CODE"
    echo "{\"installed\":\"$CODE\",\"version\":\"$(cut -c1-12 "$CODE/VERSION")\"}" ;;
  start)
    [ ${#projects[@]} -gt 0 ] || { echo "start needs at least one --project-id" >&2; exit 64; }
    [ -f "$CODE/cc_runner/worker.py" ] || { echo "run 'live-runners.sh install' first" >&2; exit 1; }
    for u in $users; do
      [ -z "$(runner_pid "$u")" ] || { echo "{\"user\":\"$u\",\"runner\":\"already_up\"}"; continue; }
      prov=claude; case "$u" in codex-*) prov=codex ;; esac
      old="$(cat "$LDIR/$u.agent" 2>/dev/null || true)"
      tok="$(mktemp "$LDIR/$u.XXXXXX.token")"; pargs=(); for p in "${projects[@]}"; do pargs+=(--project-id "$p"); done
      out="$(bash "$CC_ROOT/scripts/engine-admin.sh" register-agent --unix-user "$u" --provider "$prov" --capability dev --capability review \
              --capability validation "${pargs[@]}" --token-out "$tok")"
      aid="$(printf '%s' "$out" | sed -n 's/.*"agent_id": *"\([0-9a-f-]\{36\}\)".*/\1/p')"
      [ -n "$aid" ] || { echo "register-agent failed for $u" >&2; rm -f "$tok"; exit 1; }
      sudo -n -u "$u" -H bash -lc 'umask 077; mkdir -p ~/.cc-runner/raw; cat > ~/.cc-runner/token' < "$tok"; rm -f "$tok"
      [ -z "$old" ] || bash "$CC_ROOT/scripts/engine-admin.sh" agent-state --agent-id "$old" --state disabled >/dev/null 2>&1 || true
      echo "$aid" > "$LDIR/$u.agent"
      launch "$u" "$aid"
    done ;;
  restart)   # same agent identity and token, new process (after `install` of newer runner code)
    for u in $users; do
      aid="$(cat "$LDIR/$u.agent" 2>/dev/null || true)"
      [ -n "$aid" ] || { echo "{\"user\":\"$u\",\"runner\":\"never_started\"}"; continue; }
      pid="$(runner_pid "$u")"
      if [ -n "$pid" ]; then
        as "$u" "kill $pid"
        for _ in $(seq 1 60); do [ -z "$(runner_pid "$u")" ] && break; sleep 1; done
      fi
      launch "$u" "$aid"
    done ;;
  stop)
    for u in $users; do
      pid="$(runner_pid "$u")"
      if [ -n "$pid" ]; then as "$u" "kill $pid"; echo "{\"user\":\"$u\",\"stopped\":$pid}"; else echo "{\"user\":\"$u\",\"runner\":\"down\"}"; fi
    done ;;
  status)
    for u in $users; do
      pid="$(runner_pid "$u")"; aid="$(cat "$LDIR/$u.agent" 2>/dev/null || true)"
      last="$(as "$u" 'tail -n 1 ~/.cc-runner/runner.log 2>/dev/null | cut -c1-160' || true)"
      printf '{"user":"%s","agent_id":"%s","runner":"%s","pid":%s,"last_log":%s}\n' "$u" "$aid" "$([ -n "$pid" ] && echo up || echo down)" \
        "${pid:-null}" "$(printf '%s' "$last" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')"
    done ;;
  boot)   # after a reboot: the test stack's own containers first, then the runners with their recorded identities
    echo "$(date -Is) boot: start"
    for _ in $(seq 1 60); do docker info >/dev/null 2>&1 && break; sleep 5; done
    docker info >/dev/null 2>&1 || { echo "$(date -Is) boot: docker is not up; giving up"; exit 1; }
    # the sandbox GitLab of this host, when there is one (ADR-0018): started, never created
    for c in $(docker ps -a --format '{{.Names}}' | grep -E '^ccs4-(gitlab|runner)-[0-9]+$' || true); do docker start "$c" >/dev/null || true; done
    dc start >/dev/null 2>&1 || echo "$(date -Is) boot: compose start reported an error"
    up=""; for _ in $(seq 1 120); do curl -fsS -o /dev/null "$CC_ENGINE_URL/healthz" 2>/dev/null && { up=1; break; }; sleep 5; done
    [ -n "$up" ] || { echo "$(date -Is) boot: Engine not healthy after 10 minutes; runners not started"; exit 1; }
    "$0" restart --users "$users"
    echo "$(date -Is) boot: done" ;;
  install-boot)   # one marked @reboot line in this user's crontab; nothing else in it is touched
    line="@reboot PATH=/usr/local/bin:/usr/bin:/bin CC_STAGE=$CC_STAGE $CC_ROOT/scripts/live-runners.sh boot >> $LDIR/boot.log 2>&1 $BOOT_MARK"
    { crontab -l 2>/dev/null | grep -vF "$BOOT_MARK" || true; echo "$line"; } | crontab -
    echo "{\"boot\":\"installed\",\"log\":\"$LDIR/boot.log\"}" ;;
  remove-boot)
    { crontab -l 2>/dev/null | grep -vF "$BOOT_MARK" || true; } | crontab -
    echo '{"boot":"removed"}' ;;
  boot-status)
    if crontab -l 2>/dev/null | grep -qF "$BOOT_MARK"; then echo '{"boot":"installed"}'; else echo '{"boot":"not_installed"}'; fi ;;
  *) echo "usage: live-runners.sh install|start|restart|stop|status|boot|install-boot|remove-boot|boot-status" >&2; exit 64 ;;
esac
