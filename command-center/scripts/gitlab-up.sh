#!/usr/bin/env bash
# ADR-0018: start the S4 sandbox GitLab (stack ccs4) and bootstrap it idempotently. Never prints secrets.
#   - test CA + server cert for gitlab.ccs4.test (.state/gitlab/, 0700; the CA key never leaves it)
#   - GitLab CE + runner (deploy/s4/compose.yml), loopback port 47343
#   - synthetic users cc-broker (Maintainer, the only writer) and cc-reviewer (Reporter); tokens in .state/gitlab.env (0600)
#   - project cc-sandbox/app seeded from deploy/s4/seed, main protected (Maintainers push, no force push)
#   - one project runner (shell executor, no Docker socket) registered with the test CA
set -euo pipefail
CC_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE_DIR="${CC_STATE_DIR:-$CC_ROOT/.state}"
export CC_GITLAB_STACK="${CC_GITLAB_STACK:-ccs4}" CC_GITLAB_PORT="${CC_GITLAB_PORT:-47343}"
export CC_GITLAB_DIGEST="sha256:${CC_GITLAB_DIGEST_HEX:-e77539eb7fdda954ae9abee29c893656b3e9978e123765bab4c409e742a1bc1e}"
export CC_RUNNER_DIGEST="sha256:${CC_RUNNER_DIGEST_HEX:-41e56ca20733ae0697d33daddc91ba9e974fbcb07e87ea849e9a01e5e8474c57}"
[[ "$CC_GITLAB_STACK" =~ ^ccs[0-9][a-z0-9]*$ ]] || { echo "refusing stack name $CC_GITLAB_STACK" >&2; exit 3; }
case "$CC_GITLAB_PORT" in 47[0-9][0-9][0-9]) ;; *) echo "port outside 47000-47999" >&2; exit 3;; esac
TLS="$STATE_DIR/gitlab"; ENV_FILE="$STATE_DIR/gitlab.env"; export CC_GITLAB_TLS_DIR="$TLS"
COMPOSE=(docker compose -f "$CC_ROOT/deploy/s4/compose.yml" --env-file "$ENV_FILE")
mkdir -p "$STATE_DIR" "$TLS"; chmod 700 "$STATE_DIR" "$TLS"
umask 077

# 1. Test CA and server certificate (SAN: gitlab.ccs4.test, localhost, 127.0.0.1)
if [ ! -f "$TLS/ca.crt" ]; then
  openssl req -x509 -newkey rsa:3072 -nodes -days 825 -subj "/CN=CC Test CA (ccs4, not trusted anywhere else)" \
    -keyout "$TLS/ca.key" -out "$TLS/ca.crt" -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj "/CN=gitlab.ccs4.test" -keyout "$TLS/gitlab.ccs4.test.key" -out "$TLS/server.csr" 2>/dev/null
  printf 'subjectAltName=DNS:gitlab.ccs4.test,DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' > "$TLS/server.ext"
  openssl x509 -req -in "$TLS/server.csr" -CA "$TLS/ca.crt" -CAkey "$TLS/ca.key" -CAcreateserial -days 825 \
    -extfile "$TLS/server.ext" -out "$TLS/gitlab.ccs4.test.crt" 2>/dev/null
  rm -f "$TLS/server.csr" "$TLS/server.ext"
  chmod 644 "$TLS/ca.crt" "$TLS/gitlab.ccs4.test.crt"; chmod 644 "$TLS/gitlab.ccs4.test.key"   # read by GitLab's nginx inside the container
fi

# 2. Env file (synthetic root password; tokens are added by the bootstrap below)
if [ ! -f "$ENV_FILE" ]; then
  { echo "CC_GITLAB_STACK=$CC_GITLAB_STACK"; echo "CC_GITLAB_PORT=$CC_GITLAB_PORT"
    echo "CC_GITLAB_URL=https://gitlab.ccs4.test:$CC_GITLAB_PORT"
    echo "CC_GITLAB_INTERNAL_URL=https://gitlab.ccs4.test"
    echo "CC_GITLAB_CA_FILE=$TLS/ca.crt"
    echo "CC_GITLAB_ROOT_PASSWORD=$(openssl rand -hex 16)Aa1!"; } > "$ENV_FILE"
fi
grep -q '^CC_GITLAB_WEBHOOK_TOKEN=' "$ENV_FILE" || echo "CC_GITLAB_WEBHOOK_TOKEN=$(openssl rand -hex 24)" >> "$ENV_FILE"
set -a; . "$ENV_FILE"; set +a

# 3. GitLab first (first boot takes minutes), then bootstrap, then the runner
"${COMPOSE[@]}" up -d --wait --wait-timeout 1200 gitlab
api() {   # api METHOD PATH [curl args...]  (root token; host access via the loopback port, TLS verified against the test CA)
  local m="$1" p="$2"; shift 2
  curl -fsS --cacert "$TLS/ca.crt" --resolve "gitlab.ccs4.test:$CC_GITLAB_PORT:127.0.0.1" -X "$m" \
    -H "PRIVATE-TOKEN: $CC_GITLAB_ROOT_TOKEN" "$CC_GITLAB_URL/api/v4$p" "$@"
}
want=()
{ [ -n "${CC_GITLAB_ROOT_TOKEN:-}" ] && api GET /user >/dev/null 2>&1; } || want+=(root)
grep -q '^CC_GITLAB_BROKER_TOKEN=' "$ENV_FILE" || want+=(broker)
"${COMPOSE[@]}" cp "$CC_ROOT/scripts/gitlab-bootstrap.rb" gitlab:/tmp/cc-bootstrap.rb >/dev/null
out="$("${COMPOSE[@]}" exec -T -e CC_WANT="$(IFS=,; echo "${want[*]:-}")" gitlab gitlab-rails runner /tmp/cc-bootstrap.rb)"
"${COMPOSE[@]}" exec -T gitlab rm -f /tmp/cc-bootstrap.rb
for k in CC_GITLAB_ROOT_TOKEN CC_GITLAB_BROKER_TOKEN CC_GITLAB_PROJECT_ID CC_GITLAB_PROJECT2_ID; do
  line="$(grep "^$k=" <<<"$out" || true)"
  [ -n "$line" ] || continue
  sed -i "/^$k=/d" "$ENV_FILE"; echo "$line" >> "$ENV_FILE"
done
set -a; . "$ENV_FILE"; set +a

# 4. Seed main of each sandbox project (root, via the commits API: no git client config involved): create it, or bring seed
#    files that differ up to date with one new commit (never a rewrite), then protect it
seed_project() {
  local P="$1" has_main=0 actions msg
  api GET "/projects/$P/repository/branches/main" >/dev/null 2>&1 && has_main=1
  actions="$(cd "$CC_ROOT/deploy/s4/seed" && find . -type f | sort | sed 's|^\./||' | while read -r f; do
    if [ "$has_main" = 1 ]; then
      enc="$(jq -rn --arg p "$f" '$p|@uri')"
      if cur="$(api GET "/projects/$P/repository/files/$enc/raw?ref=main" 2>/dev/null)"; then
        [ "$cur" = "$(cat "$f")" ] && continue; act=update
      else act=create; fi
    else act=create; fi
    jq -n --arg p "$f" --arg a "$act" --rawfile c "$f" '{action:$a, file_path:$p, content:$c}'; done | jq -s .)"
  if [ "$(jq length <<<"$actions")" != 0 ]; then
    msg="seed: sandbox repository (ADR-0018)"; [ "$has_main" = 1 ] && msg="seed: update sandbox seed files (ADR-0018)"
    jq -n --argjson a "$actions" --arg m "$msg" '{branch:"main", commit_message:$m, actions:$a}' |
      api POST "/projects/$P/repository/commits" -H 'Content-Type: application/json' -d @- >/dev/null
  fi
  api DELETE "/projects/$P/protected_branches/main" >/dev/null 2>&1 || true
  api POST "/projects/$P/protected_branches" -d name=main -d push_access_level=40 -d merge_access_level=40 \
    -d allow_force_push=false >/dev/null
}
P="$CC_GITLAB_PROJECT_ID"
seed_project "$P"

# 5. Project runner (shell executor inside the runner container; registered once)
"${COMPOSE[@]}" up -d runner
if ! "${COMPOSE[@]}" exec -T runner sh -c 'grep -q "^\[\[runners\]\]" /etc/gitlab-runner/config.toml 2>/dev/null'; then
  rtoken="$(api POST /user/runners -d runner_type=project_type -d project_id="$P" -d description=ccs4-shell | jq -r .token)"
  "${COMPOSE[@]}" exec -T runner gitlab-runner register --non-interactive --url "$CC_GITLAB_INTERNAL_URL" \
    --token "$rtoken" --executor shell --tls-ca-file /etc/gitlab-runner/certs/ca.crt --name ccs4-shell >/dev/null 2>&1
  unset rtoken
fi
# 6. Project webhook to the ccs1 Engine (pipeline events only; secret token; the Engine joins ccs4-sandbox as cc-engine-ccs1)
hook_url="http://cc-engine-ccs1:8000/api/v1/integrations/gitlab/webhook"
hook_project() {
  local P="$1" id
  for id in $(api GET "/projects/$P/hooks" | jq -r --arg u "$hook_url" '.[] | select(.url == $u) | .id'); do api DELETE "/projects/$P/hooks/$id" >/dev/null; done
  api POST "/projects/$P/hooks" -d url="$hook_url" -d token="$CC_GITLAB_WEBHOOK_TOKEN" -d pipeline_events=true -d push_events=false \
    -d merge_requests_events=false -d enable_ssl_verification=true >/dev/null
}
hook_project "$P"
# ADR-0019: the second project shares the seed, the runner (enabled for it too) and the webhook
P2="${CC_GITLAB_PROJECT2_ID:-}"
if [ -n "$P2" ]; then
  seed_project "$P2"
  rid="$(api GET "/projects/$P/runners?type=project_type" | jq -r '.[0].id // empty')"
  if [ -n "$rid" ] && ! api GET "/projects/$P2/runners?type=project_type" | jq -e --argjson r "$rid" 'any(.[]; .id == $r)' >/dev/null; then
    api POST "/projects/$P2/runners" -d runner_id="$rid" >/dev/null
  fi
  hook_project "$P2"
fi
echo "gitlab ready on $CC_GITLAB_URL (stack $CC_GITLAB_STACK, project id $P; env $ENV_FILE)"
