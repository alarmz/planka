#!/usr/bin/env bash
# make doctor (B0-004): read-only, redacted Phase 0 inventory as JSON on stdout.
# Never reads token files, auth.json, env files or other users' homes. Never prints secrets.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$(cd "$ROOT/.." && pwd)"
ver() { command -v "$1" >/dev/null 2>&1 && { "$@" 2>&1 | head -1 | tr -d '\r'; } || echo "MISSING"; }
j() { jq -Rn --arg v "$1" '$v'; }

agents_json() {
  local out="[]" u
  for u in claude-ai01 claude-ai02 claude-mis claude-alarmchang codex-ai01 codex-ai02 codex-mis codex-alarmchang; do
    local exists=false uid=null mode=null readable=false provider=${u%%-*}
    if id "$u" >/dev/null 2>&1; then
      exists=true; uid=$(id -u "$u")
      mode=$(stat -c '%a' "/home/$u" 2>/dev/null || echo unknown)
      [ -r "/home/$u" ] && [ -x "/home/$u" ] && readable=true
    fi
    out=$(jq -c --arg u "$u" --arg p "$provider" --argjson e $exists --argjson uid "$uid" --arg m "$mode" --argjson r $readable \
      '. + [{unix_user:$u, provider:$p, exists:$e, uid:$uid, home_mode:$m, home_readable_by_operator:$r,
             cli_auth_status:"UNVERIFIED_NO_PRIVILEGE", seat_authorization:"UNVERIFIED_NEEDS_OWNER"}]' <<<"$out")
  done
  echo "$out"
}

planka_json() {
  local pe; pe=$(git -C "$REPO" ls-files | grep -c '\.pe\.' || true)
  jq -n --arg version "$(jq -r .version "$REPO/package.json")" \
        --arg commit "$(git -C "$REPO" log -1 --format=%H -- server client package.json)" \
        --arg image "ghcr.io/plankanban/planka:2.3.1@sha256:f767ab97b878265ea1fff826867718d6ffa95dac04cd979fb5db82489806fb51" \
        --arg license "$(grep -m1 -o 'PLANKA Community License' "$REPO/LICENSE.md")" \
        --arg licver "$(grep -m1 -oE 'Version [0-9.]+' "$REPO/LICENSE.md")" \
        --argjson pe "$pe" \
        --argjson webhooks "$( [ -f "$REPO/server/api/controllers/webhooks/create.js" ] && echo true || echo false)" \
        --argjson apikeys "$( [ -f "$REPO/server/api/controllers/users/create-api-key.js" ] && echo true || echo false)" \
        --argjson sig "$(grep -qiE 'hmac|signature' "$REPO/server/api/helpers/utils/send-webhooks.js" && echo true || echo false)" \
    '{version:$version, source_commit:$commit, pinned_image:$image, license:{name:$license, version:$licver,
      pro_enterprise_files_in_tree:$pe, internal_use_permitted_by_text:true, legal_confirmation:"PENDING_OWNER"},
      api:{rest:true, api_keys:$apikeys, webhooks:$webhooks, webhook_auth:"static bearer token", webhook_signature:$sig}}'
}

gitlab_json() {
  local host="unknown"
  command -v glab >/dev/null 2>&1 && host=$(glab config get host 2>/dev/null | head -1)
  jq -n --arg glab "$(ver glab --version)" --arg host "${host:-unknown}" \
    '{glab:$glab, default_host:$host, sandbox_project:"NOT_PROVIDED", token_scopes:"NOT_CHECKED", tier:"UNKNOWN",
      branch_protection:"UNKNOWN", company_ca:"UNKNOWN", status:"BLOCKED"}'
}

env_json() {
  jq -n --arg os "$(. /etc/os-release; echo "$NAME $VERSION_ID")" --arg kernel "$(uname -r)" --arg host "$(hostname -s)" \
        --arg selinux "$(getenforce 2>/dev/null || echo unknown)" --argjson cpus "$(nproc)" \
        --argjson mem_gib "$(free -g | awk '/^Mem:/{print $2}')" \
        --arg opt_free "$(df -h /opt | awk 'NR==2{print $4}')" \
        --argjson sudo "$(sudo -n true >/dev/null 2>&1 && echo true || echo false)" \
        --arg docker "$(ver docker --version)" --arg compose "$(ver docker compose version)" --arg podman "$(ver podman --version)" \
        --arg node "$(ver node --version)" --arg python "$(ver "$ROOT/.venv/bin/python" --version)" --arg git "$(ver git --version)" \
        --arg psql "$(ver psql --version)" --arg ffmpeg "$(ver ffmpeg -version)" --arg chrome "$(ver google-chrome --version)" \
        --arg claude "$(ver claude --version)" --arg codex "$(ver codex --version)" --arg asciinema "$(ver asciinema --version)" \
        --arg playwright "$(jq -r .version "$ROOT/node_modules/@playwright/test/package.json" 2>/dev/null || echo MISSING)" \
    '{os:$os, kernel:$kernel, host:$host, selinux:$selinux, cpus:$cpus, mem_gib:$mem_gib, opt_free:$opt_free, operator_passwordless_sudo:$sudo,
      tools:{docker:$docker, compose:$compose, podman:$podman, node:$node, python:$python, git:$git, psql:$psql, ffmpeg:$ffmpeg,
             chrome:$chrome, playwright:$playwright, claude_cli:$claude, codex_cli:$codex, asciinema:$asciinema}}'
}

blocking='[
 {"id":"D-01","topic":"PLANKA Community License internal-modification terms confirmed by company legal","owner":"Owner/Legal"},
 {"id":"D-02","topic":"GitLab sandbox project, company CA, token scopes, tier and branch protection for S4","owner":"Owner/GitLab admin"},
 {"id":"D-03","topic":"Per-account CLI auth/seat status and approved headless automation policy for the 8 accounts (needs admin-run probe)","owner":"Owner/Admin"},
 {"id":"D-04","topic":"LLM data-egress policy and cost budget for live profile (S6)","owner":"Owner/Security"},
 {"id":"D-05","topic":"Independent reviewer identity (codex-*) able to review this repo; protected CI runner ownership","owner":"Owner"},
 {"id":"D-06","topic":"8 agent accounts already run agentctl processes (existing Kandev system?): confirm they may be reused or need dedicated accounts","owner":"Owner/Admin"}
]'

jq -n --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --argjson env "$(env_json)" --argjson planka "$(planka_json)" \
      --argjson agents "$(agents_json)" --argjson gitlab "$(gitlab_json)" --argjson blocking "$blocking" \
  '{schema_version:1, generated_at:$at, environment:$env, planka:$planka, agents:$agents, gitlab:$gitlab,
    unresolved_blocking_decisions:$blocking, redaction:"no token/auth/env files read; other homes not accessed"}'
