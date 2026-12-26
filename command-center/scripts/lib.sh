#!/usr/bin/env bash
# Shared helpers. Never prints secrets.
set -euo pipefail
CC_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export CC_ROOT
STATE_DIR="${CC_STATE_DIR:-$CC_ROOT/.state}"
# CC_STAGE selects the isolated stack (S0: Planka baseline; S1: + Engine DB). Default S0 keeps every S0 script unchanged.
export CC_STAGE="${CC_STAGE:-S0}"
case "$CC_STAGE" in
  S0) _stack=ccs0; _port=47100 ;;
  S1|S2|S3|S4|S5) _stack=ccs1; _port=47110; _eport=47210 ;;   # ADR-0011 §1, ADR-0012, ADR-0016: S2-S5 (fake profile) run on the S1 stack
  TRIAL) _stack=ccs2; _port=47120; _eport=47220 ;;   # ADR-0017: hands-on prototype, never acceptance evidence
  *) echo "unsupported CC_STAGE=$CC_STAGE" >&2; exit 3 ;;
esac
_lc="$(echo "$CC_STAGE" | tr 'A-Z' 'a-z')"
case "$_lc" in s2|s3|s4|s5) _lc=s1 ;; esac
ENV_FILE="$STATE_DIR/$_lc.env"
_deploy="$_lc"; [ "$_lc" = trial ] && _deploy=s1   # the trial stack runs the S1 compose under its own name and ports
COMPOSE_FILE="$CC_ROOT/deploy/$_deploy/compose.yml"
if [ "$_deploy" = s1 ]; then
  export CC_ENGINE_PORT="${CC_ENGINE_PORT:-$_eport}" CC_ENGINE_DB_PORT="${CC_ENGINE_DB_PORT:-$((_eport + 1))}"
  _ev=s1; [ "$_lc" = trial ] && _ev=trial
  export CC_EVIDENCE_DIR="${CC_EVIDENCE_DIR:-$STATE_DIR/evidence-$_ev}"
  export CC_ENGINE_IMAGE="${CC_ENGINE_IMAGE:-cc-engine:$_ev-local}"
  # Server-side secret files of this stack's Engine (GitLab, AD, Notion master key): mounted read-only, read through the
  # host user's group. The trial stack has its own directory.
  _sec=secrets; [ "$_lc" = trial ] && _sec=secrets-trial
  export CC_SECRETS_HOST_DIR="${CC_SECRETS_HOST_DIR:-$STATE_DIR/$_sec}" CC_HOST_GID="${CC_HOST_GID:-$(id -g)}"
fi
is_engine_stack() { [ "$_deploy" = s1 ]; }
export CC_STACK_NAME="${CC_STACK_NAME:-$_stack}"
export CC_PLANKA_PORT="${CC_PLANKA_PORT:-$_port}"

# Refuse anything that looks like a production target (SPEC §9.4).
guard_not_production() {
  # Allowlist (not denylist): only Command Center test stacks named ccs<digit>[a-z0-9]* may be touched.
  [[ "$CC_STACK_NAME" =~ ^ccs[0-9][a-z0-9]*$ ]] || { echo "refusing stack name $CC_STACK_NAME (allowlist ^ccs[0-9][a-z0-9]*$)" >&2; exit 3; }
  case "$CC_PLANKA_PORT" in 47[0-9][0-9][0-9]) ;; *) echo "port $CC_PLANKA_PORT outside reserved test range 47000-47999" >&2; exit 3;; esac
}
load_env() { [ -f "$ENV_FILE" ] || { echo "missing $ENV_FILE; run scripts/env-up.sh" >&2; exit 2; }; set -a; . "$ENV_FILE"; set +a; }
# ADR-0018: the ccs1 Engine joins the sandbox GitLab (overlay + its env) only while that sandbox's network exists.
gitlab_overlay() {
  # only the S1 Engine stack itself (ccs1 on deploy/s1): never a stack a script points elsewhere (restore.sh -> deploy/s0, B0-005)
  [ "$COMPOSE_FILE" = "$CC_ROOT/deploy/s1/compose.yml" ] && [ "$CC_STACK_NAME" = ccs1 ] && [ "$_lc" != trial ] \
    && [ -f "$STATE_DIR/gitlab.env" ] && docker network inspect ccs4-sandbox >/dev/null 2>&1
}
# ADR-0019 §2.2: the Engine reads GitLab secrets only from files. The sandbox's are written from gitlab.env into
# secrets/gitlab/sandbox/ (dir 0750, files 0640; the Engine container joins the host user's group to read them).
sync_gitlab_secrets() {
  local d="$CC_SECRETS_HOST_DIR/gitlab/sandbox"   # the directory the Engine mounts, also when it was overridden
  mkdir -p "$d"; chmod 750 "$CC_SECRETS_HOST_DIR" "$CC_SECRETS_HOST_DIR/gitlab" "$d"
  (
    set -e
    set -a; . "$STATE_DIR/gitlab.env"; set +a
    umask 027
    # dc() may run several times at once (C1-003 starts two schedulers): every writer uses its own temp file and an
    # atomic rename, and an unchanged file is left alone, so readers never see a partial or missing secret.
    put() {   # put <name>  (content on stdin)
      local t; t="$(mktemp "$d/.$1.XXXXXX")"
      cat > "$t"; chmod 640 "$t"
      if cmp -s "$t" "$d/$1" && [ "$(stat -c %a "$d/$1")" = 640 ]; then rm -f "$t"; else mv -f "$t" "$d/$1"; fi
    }
    printf '%s\n' "$CC_GITLAB_BROKER_TOKEN" | put token
    printf '%s\n' "$CC_GITLAB_WEBHOOK_TOKEN" | put webhook
    put ca.crt < "$CC_GITLAB_CA_FILE"
  )
}
# Test-only overlays of the ccs1 Engine stack, each present only after its own script provisioned it.
s1_test_stack() { [ "$COMPOSE_FILE" = "$CC_ROOT/deploy/s1/compose.yml" ] && [ "$CC_STACK_NAME" = ccs1 ] && [ "$_lc" != trial ]; }
# ADR-0023 §2.7: scripts/ldap-up.sh. ldap.env keeps the generated values between runs; ldap.on says the directory is up
# (CC_LDAP_OVERLAY=1: ldap-up.sh itself, while it is bringing the directory up or managing it).
ldap_overlay() { s1_test_stack && [ -f "$STATE_DIR/ldap.env" ] && { [ -f "$STATE_DIR/ldap.on" ] || [ "${CC_LDAP_OVERLAY:-}" = 1 ]; }; }
notion_fake_overlay() { s1_test_stack && [ -f "$STATE_DIR/notion-fake.env" ]; }   # ADR-0025 §3: scripts/notion-fake.sh
dc() {
  local args=(-f "$COMPOSE_FILE" --env-file "$ENV_FILE")
  # The Engine's secrets mount must exist before compose runs: docker would create a missing source as root, and neither
  # the Engine nor these scripts could write to it afterwards.
  if [ -n "${CC_SECRETS_HOST_DIR:-}" ] && [ ! -d "$CC_SECRETS_HOST_DIR" ]; then mkdir -p "$CC_SECRETS_HOST_DIR"; chmod 750 "$CC_SECRETS_HOST_DIR"; fi
  if gitlab_overlay; then
    sync_gitlab_secrets
    args+=(-f "$CC_ROOT/deploy/s4/engine-gitlab.yml" --env-file "$STATE_DIR/gitlab.env")
  fi
  if ldap_overlay; then args+=(-f "$CC_ROOT/deploy/s1/ldap/compose.yml" --env-file "$STATE_DIR/ldap.env"); fi
  if notion_fake_overlay; then args+=(-f "$CC_ROOT/deploy/s1/notion-fake.yml" --env-file "$STATE_DIR/notion-fake.env"); fi
  docker compose "${args[@]}" "$@"
}
wait_healthy() {
  local deadline=$(( $(date +%s) + ${1:-180} ))
  until curl -fsS -o /dev/null "http://127.0.0.1:$CC_PLANKA_PORT/" ; do
    [ "$(date +%s)" -lt "$deadline" ] || { echo "planka not ready" >&2; return 1; }
    sleep 2
  done
}
