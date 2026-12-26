#!/usr/bin/env bash
# ADR-0024 §2.2: put a LOCAL git repository on the sandbox GitLab (ccs4, scripts/gitlab-up.sh) so the import wizard
# (/projects/import) can be tried end to end. ONLY the sandbox: the wizard itself never creates GitLab projects or pushes
# code, and a company GitLab is never touched by this script. Everything that is not the sandbox is refused before any
# network or git call.
#
#   import-repo.sh --repo PATH --path group/name
#
# Creates the group and project if missing (private), pushes the repo's main (never forced), adds the broker (cc-broker)
# as Maintainer, protects main (Maintainers push, no force push) and adds the Engine webhook (pipeline events). Prints the
# GitLab project id; then a repo_admin adds it as a repo target in Repo 設定 and runs 測試連線. Never prints a token.
#
# The push never runs inside the source repository (RE5-2): main is copied into a fresh temporary bare repository and
# pushed from there, by a git that reads no user or system config and inherits none of the caller's environment, to one
# fixed https URL on the sandbox host; the credential is scoped to that URL, redirects are not followed, hooks never run.
# CC_STAGE: S1 when unset; any other value must be an Engine test stage lib.sh knows (S1-S5, TRIAL), never replaced.
export CC_STAGE="${CC_STAGE:-S1}"
. "$(dirname "$0")/lib.sh"
set -euo pipefail
refuse() { echo "import-repo: refusing: $*" >&2; exit 3; }
is_engine_stack || refuse "stage $CC_STAGE is not an Engine test stage"
( guard_not_production ) || refuse "not a Command Center test stack"

GL_ENV="$STATE_DIR/gitlab.env"
[ -f "$GL_ENV" ] || refuse "$GL_ENV missing: only the sandbox GitLab is supported (run scripts/gitlab-up.sh)"
set -a; . "$GL_ENV"; set +a
[[ "${CC_GITLAB_STACK:-}" =~ ^ccs[0-9][a-z0-9]*$ ]] || refuse "GitLab stack '${CC_GITLAB_STACK:-}' is not a sandbox stack"
[[ "${CC_GITLAB_PORT:-}" =~ ^47[0-9]{3}$ ]] || refuse "GitLab port outside the reserved test range 47000-47999"
[[ "${CC_GITLAB_URL:-}" =~ ^https://(gitlab\.ccs4\.test|127\.0\.0\.1|localhost):([0-9]+)$ ]] && [ "${BASH_REMATCH[2]}" = "$CC_GITLAB_PORT" ] \
  || refuse "GitLab URL is not the sandbox (https://gitlab.ccs4.test:<test port>)"
GL_HOST="${BASH_REMATCH[1]}"
GL_BASE="https://$GL_HOST:$CC_GITLAB_PORT"   # rebuilt from the checked parts: the only host anything is sent to
[ -n "${CC_GITLAB_ROOT_TOKEN:-}" ] && [ -f "${CC_GITLAB_CA_FILE:-}" ] || refuse "sandbox root token or CA missing (run scripts/gitlab-up.sh)"

repo=""; path=""
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) repo="${2:-}"; shift 2 || exit 64 ;;
    --path) path="${2:-}"; shift 2 || exit 64 ;;
    *) echo "unknown argument $1" >&2; exit 64 ;;
  esac
done
[ -d "$repo" ] || { echo "--repo must be a local git repository" >&2; exit 64; }
[[ "$path" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$ ]] && [[ "$path" != *..* ]] \
  || { echo "--path must be group/name" >&2; exit 64; }
group="${path%%/*}"; name="${path#*/}"
repo="$(cd "$repo" && pwd -P)"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# every child gets only this environment: no caller variables (GIT_*, proxies, tokens), no user or system git config
clean=(env -i "PATH=$PATH" "HOME=$work" LANG=C GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false)
cgit() { "${clean[@]}" git -c core.hooksPath=/dev/null -c credential.helper= "$@"; }

cgit -C "$repo" rev-parse --verify -q refs/heads/main >/dev/null || { echo "the repository has no main branch" >&2; exit 64; }

api() {   # api METHOD PATH [curl args...]  (root token from a here-string header, never argv; TLS verified with the test CA)
  local m="$1" p="$2"; shift 2
  "${clean[@]}" curl -q --proto =https --max-redirs 0 -fsS --cacert "$CC_GITLAB_CA_FILE" --resolve "$GL_HOST:$CC_GITLAB_PORT:127.0.0.1" -X "$m" \
    -H @<(printf 'PRIVATE-TOKEN: %s\n' "$CC_GITLAB_ROOT_TOKEN") "$GL_BASE/api/v4$p" "$@"
}
enc() { jq -rn --arg v "$1" '$v|@uri'; }

gid="$(api GET "/groups/$(enc "$group")" 2>/dev/null | jq -r '.id // empty' || true)"
[ -n "$gid" ] || gid="$(api POST /groups -d "name=$group" -d "path=$group" -d visibility=private | jq -r .id)"
pid="$(api GET "/projects/$(enc "$path")" 2>/dev/null | jq -r '.id // empty' || true)"
[ -n "$pid" ] || pid="$(api POST /projects -d "name=$name" -d "path=$name" -d "namespace_id=$gid" -d visibility=private | jq -r .id)"
[[ "$pid" =~ ^[0-9]+$ ]] || { echo "could not create the sandbox project" >&2; exit 1; }

broker="$(api GET "/users?username=cc-broker" | jq -r '.[0].id // empty')"
if [ -n "$broker" ] && ! api GET "/projects/$pid/members/$broker" >/dev/null 2>&1; then
  api POST "/projects/$pid/members" -d "user_id=$broker" -d access_level=40 >/dev/null
fi

# copy main only into a fresh bare repository (local file transport, no tags, no submodules), then push it from there
cgit init -q --bare "$work/main.git"
cgit -C "$work/main.git" -c protocol.allow=never -c protocol.file.allow=always \
  fetch -q --no-tags --no-recurse-submodules "$repo" refs/heads/main:refs/heads/main
# push main as root: https only, to the fixed sandbox URL; the credential reaches git through the environment (GIT_CONFIG_*,
# never argv) and only for that URL; no redirects; never forced
auth="$(printf 'root:%s' "$CC_GITLAB_ROOT_TOKEN" | base64 -w0)"
"${clean[@]}" GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.$GL_BASE/.extraHeader" GIT_CONFIG_VALUE_0="Authorization: Basic $auth" \
  git -C "$work/main.git" -c core.hooksPath=/dev/null -c credential.helper= -c protocol.allow=never -c protocol.https.allow=always \
    -c http.followRedirects=false -c http.sslVerify=true -c "http.sslCAInfo=$CC_GITLAB_CA_FILE" \
    -c "http.curloptResolve=$GL_HOST:$CC_GITLAB_PORT:127.0.0.1" \
    push --porcelain --no-verify "$GL_BASE/$path.git" refs/heads/main:refs/heads/main >/dev/null
unset auth

api DELETE "/projects/$pid/protected_branches/main" >/dev/null 2>&1 || true
api POST "/projects/$pid/protected_branches" -d name=main -d push_access_level=40 -d merge_access_level=40 -d allow_force_push=false >/dev/null

hook_url="http://cc-engine-ccs1:8000/api/v1/integrations/gitlab/webhook"
for id in $(api GET "/projects/$pid/hooks" | jq -r --arg u "$hook_url" '.[] | select(.url == $u) | .id'); do api DELETE "/projects/$pid/hooks/$id" >/dev/null; done
jq -n --arg u "$hook_url" \
  '{url: $u, token: (env.CC_GITLAB_WEBHOOK_TOKEN // ""), pipeline_events: true, push_events: false, merge_requests_events: false, enable_ssl_verification: true}' |
  api POST "/projects/$pid/hooks" -H 'Content-Type: application/json' --data-binary @-  >/dev/null

jq -n --argjson id "$pid" --arg p "$path" \
  '{gitlab_project_id: $id, project_path: $p, next: "Repo 設定：在 sandbox 連線新增這個 target 並執行測試連線，然後到「匯入既有專案」"}'
