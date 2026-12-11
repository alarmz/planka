#!/usr/bin/env bash
# Run one suite against the isolated stack and produce a verified evidence run.
# Usage: run-suite.sh <e2e|negative|terminal|contract> [extra args passed to the runner]
# Env: STAGE (default S0), CASES (comma list of expected case IDs), ALLOW_DIRTY=1 for dev-only runs (never gate-eligible).
set -euo pipefail
# The stage selects its own isolated stack (lib.sh); cumulative regression of earlier stages runs on that same stack.
export CC_STAGE="${STAGE:-${CC_STAGE:-S0}}"
. "$(dirname "$0")/lib.sh"
guard_not_production
suite="${1:?suite}"; shift || true
STAGE="$CC_STAGE"
export PYTHONPATH="$CC_ROOT/tools${PYTHONPATH:+:$PYTHONPATH}"
cd "$CC_ROOT"
if [ -n "$(git -C "$CC_ROOT/.." status --porcelain --untracked-files=no -- command-center docs)$(git -C "$CC_ROOT/.." status --porcelain -- command-center)" ] && [ "${ALLOW_DIRTY:-0}" != 1 ]; then
  echo "working tree dirty: commit first (evidence must bind to an exact candidate SHA)" >&2; exit 4
fi
SHA="$(git rev-parse HEAD)"
RUN_ID="${RUN_ID:-$(cat /proc/sys/kernel/random/uuid)}"
case "$suite" in negative) BUCKET="$STAGE-negative-control" ;; *) BUCKET="$STAGE" ;; esac
[ "${ALLOW_DIRTY:-0}" = 1 ] && BUCKET="dev-dirty"
# Any extra runner arguments (-k, file filters, --grep...) may select a subset of tests: never gate-eligible.
[ "$#" -gt 0 ] && BUCKET="dev-partial"
RUN_DIR="$CC_ROOT/artifacts/command-center/$BUCKET/$SHA/$RUN_ID"
# Run IDs are never reused: refuse to write into an existing run directory (SPEC §9.4).
[ -e "$RUN_DIR" ] && { echo "run directory already exists: $RUN_DIR" >&2; exit 5; }
mkdir -p "$RUN_DIR"/{app-logs,terminal,build}
load_env
export E2E_BASE_URL="http://127.0.0.1:$CC_PLANKA_PORT" CC_ENV_FILE="$ENV_FILE"
STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# Environment digest: pinned images, runtimes and lockfiles.
{
  sha256sum "$COMPOSE_FILE" package-lock.json uv.lock playwright.config.ts
  docker image inspect --format '{{index .RepoDigests 0}}' ghcr.io/plankanban/planka:2.3.1 postgres:16
  node --version; .venv/bin/python --version; jq -r .version node_modules/@playwright/test/package.json
} > "$RUN_DIR/build/env.txt" 2>&1
ENV_DIGEST="$(sha256sum "$RUN_DIR/build/env.txt" | cut -d' ' -f1)"

rc=0
case "$suite" in
  e2e)      selout="$(PYTHONPATH=tools .venv/bin/python -m cc_evidence.cli select --stage "$STAGE" --suite e2e)" || exit 4; mapfile -t sel <<<"$selout"
            cmd=(npx playwright test --project=chromium "${sel[@]}" "$@") ;;
  negative) cmd=(npx playwright test --project=negative-control "$@") ;;
  terminal) selout="$(PYTHONPATH=tools .venv/bin/python -m cc_evidence.cli select --stage "$STAGE" --suite terminal)" || exit 4; mapfile -t sel <<<"$selout"
            cmd=(.venv/bin/pytest "${sel[@]}" -p no:cacheprovider -v --junitxml="$RUN_DIR/raw-terminal/junit.xml" "$@") ;;
  contract) cmd=(.venv/bin/pytest tests/contract -p no:cacheprovider -v --junitxml="$RUN_DIR/raw-terminal/junit.xml" "$@") ;;
  *) echo "unknown suite $suite" >&2; exit 2 ;;
esac
printf '%q ' "${cmd[@]}" > "$RUN_DIR/terminal/command.txt"
export E2E_RUN_DIR="$RUN_DIR/raw" CC_TERMINAL_DIR="$RUN_DIR/raw-terminal"
mkdir -p "$CC_TERMINAL_DIR"
if [ "$suite" = terminal ] || [ "$suite" = contract ]; then
  # Real terminal recording (asciinema not installed; script(1) typescript + timing, replay with scriptreplay).
  script -q -e -T "$RUN_DIR/terminal/session.timing" -c "$(cat "$RUN_DIR/terminal/command.txt")" "$RUN_DIR/terminal/session.typescript" || rc=$?
else
  "${cmd[@]}" > "$RUN_DIR/terminal/runner-output.log" 2>&1 || rc=$?
fi
FINISHED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "$(cat "$RUN_DIR/terminal/command.txt") -> exit $rc (started $STARTED finished $FINISHED)" > "$RUN_DIR/terminal/command.log"

# Service logs for the run window (synthetic data only; redact anything that looks like a bearer token).
for svc in planka postgres; do
  {
    echo "=== service status at $FINISHED ==="
    dc ps --format "{{.Service}} {{.State}} {{.Status}} {{.Image}}" "$svc" 2>&1 || true
    echo "=== logs since $STARTED ==="
    dc logs --no-color --since "$STARTED" "$svc" 2>&1 | sed -E 's/(Bearer )[A-Za-z0-9._-]+/\1[REDACTED]/g' || true
  } > "$RUN_DIR/app-logs/$svc.log"
done

extra=()
[ "$suite" = contract ] && extra+=(--case-override B0-006 --terminal)
[ "$suite" = terminal ] && extra+=(--terminal)
.venv/bin/python -m cc_evidence.cli collect --run-dir "$RUN_DIR" --stage "$STAGE" --expected "${CASES:-}" \
  --env-digest "$ENV_DIGEST" --command-ref "run-suite.sh $suite $*" --started-at "$STARTED" --finished-at "$FINISHED" --runner-exit "$rc" "${extra[@]}" \
  | tee "$RUN_DIR/collect.out"
echo "RUN_DIR=$RUN_DIR"
echo "RUNNER_EXIT=$rc"
exit "$rc"
