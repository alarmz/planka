#!/usr/bin/env bash
# Run one suite against the isolated stack and produce a verified evidence run.
# Usage: run-suite.sh <e2e|negative|terminal|contract> [extra args passed to the runner]
# Env: STAGE (default S0), CASES (comma list of expected case IDs), ALLOW_DIRTY=1 for dev-only runs (never gate-eligible).
set -euo pipefail
# The stage selects its own isolated stack (lib.sh); cumulative regression of earlier stages runs on that same stack.
export CC_STAGE="${STAGE:-${CC_STAGE:-S0}}"
case "$CC_STAGE" in S[0-7]) ;; *) echo "run-suite: $CC_STAGE is not an acceptance stage (the TRIAL stack never produces evidence, ADR-0017)" >&2; exit 3 ;; esac
. "$(dirname "$0")/lib.sh"
guard_not_production
suite="${1:?suite}"; shift || true
STAGE="$CC_STAGE"
# ADR-0018: one profile per run. PROFILE=sandbox runs only the sandbox-profile cases (S4 GitLab), needs the ccs4 overlay.
PROFILE="${PROFILE:-fake}"
case "$PROFILE" in fake|sandbox) ;; *) echo "run-suite: profile $PROFILE not supported here" >&2; exit 3 ;; esac
if [ "$PROFILE" = sandbox ] && ! gitlab_overlay; then
  echo "INFRA: PROFILE=sandbox needs the sandbox GitLab (scripts/gitlab-up.sh) and ccs1 started while it was up" >&2; exit 2
fi
export PYTHONPATH="$CC_ROOT/tools${PYTHONPATH:+:$PYTHONPATH}"
cd "$CC_ROOT"
if [ -n "$(git -C "$CC_ROOT/.." status --porcelain --untracked-files=no -- command-center docs)$(git -C "$CC_ROOT/.." status --porcelain -- command-center)" ] && [ "${ALLOW_DIRTY:-0}" != 1 ]; then
  echo "working tree dirty: commit first (evidence must bind to an exact candidate SHA)" >&2; exit 4
fi
SHA="$(git rev-parse HEAD)"
RUN_ID="${RUN_ID:-$(cat /proc/sys/kernel/random/uuid)}"
case "$suite" in negative) BUCKET="$STAGE-negative-control" ;; *) BUCKET="$STAGE" ;; esac
[ "$PROFILE" = sandbox ] && [ "$suite" != negative ] && BUCKET="$STAGE-sandbox"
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
  if [ "$CC_STAGE" != S0 ]; then docker image inspect --format 'engine {{.Id}} source={{index .Config.Labels "cc.source_sha"}}' cc-engine:s1-local; fi
} > "$RUN_DIR/build/env.txt" 2>&1
ENV_DIGEST="$(sha256sum "$RUN_DIR/build/env.txt" | cut -d' ' -f1)"

# S1+: evidence is only meaningful for an Engine image built from exactly this candidate (clean tree, same HEAD).
if [ "$CC_STAGE" != S0 ] && [ "$suite" != contract ] && [ "$suite" != negative ]; then
  img_src="$(docker image inspect --format '{{index .Config.Labels "cc.source_sha"}}' cc-engine:s1-local 2>/dev/null || true)"
  if [ "$img_src" != "$(git rev-parse HEAD)" ]; then
    echo "INFRA: engine image source '$img_src' != HEAD $(git rev-parse --short HEAD); rebuild with CC_STAGE=S1 scripts/env-up.sh on a clean tree" >&2
    exit 2
  fi
fi

rc=0
case "$suite" in
  e2e)      selout="$(PYTHONPATH=tools .venv/bin/python -m cc_evidence.cli select --stage "$STAGE" --suite e2e --profile "$PROFILE")" || exit 4; mapfile -t sel <<<"$selout"
            cmd=(npx playwright test --project=chromium "${sel[@]}" "$@") ;;
  negative) cmd=(npx playwright test --project=negative-control "$@") ;;
  terminal) selout="$(PYTHONPATH=tools .venv/bin/python -m cc_evidence.cli select --stage "$STAGE" --suite terminal --profile "$PROFILE")" || exit 4; mapfile -t sel <<<"$selout"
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
# Stop runner workers the tests started but did not stop (e.g. a test that hit its timeout); recorded with the run.
if [ "$CC_STAGE" != S0 ]; then bash "$CC_ROOT/scripts/runner-ctl.sh" stop-all > "$RUN_DIR/terminal/runner-cleanup.json" 2>&1 || true; fi
echo "$(cat "$RUN_DIR/terminal/command.txt") -> exit $rc (started $STARTED finished $FINISHED)" > "$RUN_DIR/terminal/command.log"

# Service logs for the run window (synthetic data only; redact anything that looks like a bearer token).
svcs=(planka postgres); [ "$CC_STAGE" != S0 ] && svcs+=(engine engine-db)
for svc in "${svcs[@]}"; do
  {
    echo "=== service status at $FINISHED ==="
    dc ps --format "{{.Service}} {{.State}} {{.Status}} {{.Image}}" "$svc" 2>&1 || true
    echo "=== logs since $STARTED ==="
    dc logs --no-color --since "$STARTED" "$svc" 2>&1 | sed -E 's/(Bearer )[A-Za-z0-9._-]+/\1[REDACTED]/g' || true
  } > "$RUN_DIR/app-logs/$svc.log"
done
# Runner worker logs (host processes, S1+) written during this run: attempt ids and exit codes only, no tokens.
if [ -d "$STATE_DIR/runners" ]; then
  find "$STATE_DIR/runners" -maxdepth 1 -name '*.log' -newermt "$STARTED" -print0 2>/dev/null \
    | xargs -0 -r cat > "$RUN_DIR/app-logs/runners.log" || true
  [ -s "$RUN_DIR/app-logs/runners.log" ] || rm -f "$RUN_DIR/app-logs/runners.log"
fi

extra=()
[ "$suite" = contract ] && extra+=(--case-override B0-006 --terminal)
[ "$suite" = terminal ] && extra+=(--terminal)
.venv/bin/python -m cc_evidence.cli collect --run-dir "$RUN_DIR" --stage "$STAGE" --profile "$PROFILE" --expected "${CASES:-}" \
  --env-digest "$ENV_DIGEST" --command-ref "run-suite.sh $suite $*" --started-at "$STARTED" --finished-at "$FINISHED" --runner-exit "$rc" "${extra[@]}" \
  | tee "$RUN_DIR/collect.out"
echo "RUN_DIR=$RUN_DIR"
echo "RUNNER_EXIT=$rc"
exit "$rc"
