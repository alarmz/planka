#!/usr/bin/env bash
# ADR-0016 §5: verification worker for reruns requested in the Test Center (POST /test-runs). Runs on the host, under its
# own account, against the isolated S1 stack only. It never takes a command from the request: only registered case ids
# (validated ^[A-Z][0-9]-[0-9]{3}$), at the commit the stack was built from. A rerun is a subset run -> bucket dev-partial,
# never gate-eligible; its run id is the one the API handed out, so the old history stays and the new run is linked.
#   rerun-worker.sh once     handle at most one queued job
set -euo pipefail
export CC_STAGE=S3
. "$(dirname "$0")/lib.sh"
guard_not_production
cd "$CC_ROOT"
admin() { bash "$CC_ROOT/scripts/engine-admin.sh" "$@"; }
job="$(admin rerun-claim)"
[ "$job" = "{}" ] && { echo '{"job": null}'; exit 0; }
id="$(jq -r .id <<<"$job")"; pid="$(jq -r .project_id <<<"$job")"; sha="$(jq -r .commit_sha <<<"$job")"
fail() { admin rerun-finish --id "$id" --state failed --detail "$1" >/dev/null; echo "{\"job\": \"$id\", \"state\": \"failed\", \"detail\": \"$1\"}"; exit 0; }
[[ "$id" =~ ^[0-9a-f-]{36}$ ]] || fail "bad job id"
mapfile -t cases < <(jq -r '.case_ids[]' <<<"$job")
for c in "${cases[@]}"; do [[ "$c" =~ ^[A-Z][0-9]-[0-9]{3}$ ]] || fail "bad case id"; done
[ "$(git rev-parse HEAD)" = "$sha" ] || fail "BLOCKED: the stack runs $(git rev-parse --short HEAD), not ${sha:0:12}; rerun at that commit needs its stack"
modes="$(jq -r '[.modes[]] | unique | join(",")' <<<"$job")"
case "$modes" in
  ui) suite=e2e; filt=(--grep "$(IFS='|'; echo "${cases[*]}")") ;;
  terminal) suite=terminal; filt=(-k "$(printf '%s or ' "${cases[@]}" | sed 's/ or $//; s/-/_/g')") ;;
  *) fail "one rerun runs one kind of test (ui or terminal), got: $modes" ;;
esac
rc=0; out="$(RUN_ID="$id" STAGE=S3 CASES="$(IFS=,; echo "${cases[*]}")" scripts/run-suite.sh "$suite" "${filt[@]}" 2>&1)" || rc=$?
dir="$(sed -n 's/^RUN_DIR=//p' <<<"$out" | tail -1)"
[ -n "$dir" ] && [ -f "$dir/manifest.json" ] || fail "INFRA_ERROR: run-suite rc=$rc produced no manifest"
admin import-run --run-dir "$dir" --project-id "$pid" >/dev/null || fail "import refused (see engine-admin output)"
admin rerun-finish --id "$id" --state done --run-id "$id" --detail "run-suite $suite rc=$rc" >/dev/null
echo "{\"job\": \"$id\", \"state\": \"done\", \"run_dir\": \"$dir\", \"rc\": $rc}"
