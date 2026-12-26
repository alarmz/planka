#!/usr/bin/env bash
# ADR-0023 §2.7: the test directory for AD login (stack ccs1 only) and the Engine pointed at it. Never the company AD.
# Never prints secrets.
#
#   ldap-up.sh [up]                    test CA + certificate, random passwords, start the directory, restart the Engine with CC_AD_*
#   ldap-up.sh down                    remove the directory and restart the Engine without AD
#   ldap-up.sh reset                   back to the seed accounts (deploy/s1/ldap/users.ldif)
#   ldap-up.sh stop | start            the directory goes offline / comes back (start also resets it)
#   ldap-up.sh set-uac <account> <n>   userAccountControl of a synthetic account (512 enabled, 514 disabled)
#   ldap-up.sh rename <account> <new>  rename in the directory (same objectGUID)
#   ldap-up.sh delete <account>
#
# Files it owns under .state/ (all gitignored): ldap.env (0600: host name, port, synthetic passwords), ldap/ (0700: test CA and
# server certificate), secrets/ad/{bind_password,ca.crt} (0640 in 0750, read by the Engine container through the host group,
# like secrets/gitlab/).
export CC_STAGE=S1
. "$(dirname "$0")/lib.sh"
guard_not_production
load_env
set -euo pipefail
LDAP_ENV="$STATE_DIR/ldap.env"
TLS_DIR="$STATE_DIR/ldap"
SECRETS="$CC_SECRETS_HOST_DIR"   # the directory the Engine mounts (scripts/lib.sh), also when it was overridden
action="${1:-up}"; shift || true

# the stack's compose with this overlay: scripts/lib.sh composes every overlay of the stack (sandbox GitLab, fake Notion),
# so restarting the Engine here keeps its other settings
ldc() { CC_LDAP_OVERLAY=1 dc "$@"; }
need_env() { [ -f "$LDAP_ENV" ] || { echo "missing $LDAP_ENV; run scripts/ldap-up.sh" >&2; exit 2; }; }
account() { [[ "${1:-}" =~ ^[a-z][a-z0-9]{0,31}$ ]] || { echo "account names are lower-case letters and digits" >&2; exit 64; }; }
ctl() { need_env; ldc exec -T ldap /opt/cc-ldap/ctl.sh "$@"; }

rollback_up() {
  local status=$? failed=0
  trap - EXIT
  if [ "$restore_stack" = 0 ]; then
    echo "LDAP preparation failed. Check prerequisites and retry scripts/ldap-up.sh up." >&2
    exit "$status"
  fi
  rm -f "$STATE_DIR/ldap.on" || failed=1
  ldc rm -sf ldap >/dev/null 2>&1 || failed=1
  CC_LDAP_OVERLAY=0 dc up -d --wait --wait-timeout 180 engine >/dev/null 2>&1 || failed=1
  if (( failed )); then
    echo "LDAP setup and cleanup failed. Check Docker and run scripts/ldap-up.sh down before retrying." >&2
  else
    echo "LDAP setup failed. AD is off. Check Docker and retry scripts/ldap-up.sh up." >&2
  fi
  exit "$status"
}

case "$action" in
  up)
    restore_stack=0
    if [ -f "$STATE_DIR/ldap.on" ]; then restore_stack=1; fi
    trap rollback_up EXIT
    command -v openssl >/dev/null || { echo "openssl is required" >&2; exit 2; }
    mkdir -p "$STATE_DIR"; chmod 700 "$STATE_DIR"
    host="ldap.$CC_STACK_NAME.test"
    if [ ! -f "$LDAP_ENV" ]; then
      ( umask 077
        admin_pw="$(openssl rand -hex 18)"
        bind_pw="$(openssl rand -hex 18)"
        user_pw="$(openssl rand -hex 12)"
        { echo "CC_LDAP_HOST=$host"; echo "CC_LDAP_PORT=${CC_LDAP_PORT:-47636}"; echo "CC_LDAP_TLS_DIR=$TLS_DIR"
          echo "CC_LDAP_BASE_DN=ou=people,dc=cctest,dc=invalid"
          echo "CC_LDAP_BIND_DN=cn=svc-cc,ou=service,dc=cctest,dc=invalid"
          echo "CC_LDAP_USER_FILTER=(&(objectClass=person)(objectClass=user))"
          echo "CC_LDAP_ADMIN_PASSWORD=$admin_pw"
          echo "CC_LDAP_BIND_PASSWORD=$bind_pw"
          echo "CC_LDAP_USER_PASSWORD=${user_pw}Aa1!"; } > "$LDAP_ENV" )
    fi
    port="$(sed -n 's/^CC_LDAP_PORT=//p' "$LDAP_ENV")"
    case "$port" in 47[0-9][0-9][0-9]) ;; *) echo "LDAP port outside reserved test range 47000-47999" >&2; exit 3 ;; esac
    bash "$CC_ROOT/deploy/s1/ldap/make-ca.sh" "$TLS_DIR" "$host"
    # what the Engine reads: the query account's password and the test CA, as files (ADR-0023 §2.4)
    mkdir -p "$SECRETS/ad"; chmod 750 "$SECRETS" "$SECRETS/ad"
    ( umask 027
      put() {   # put <name>  (content on stdin): atomic, and an unchanged file is left alone
        local t; t="$(mktemp "$SECRETS/ad/.$1.XXXXXX")"
        cat > "$t"; chmod 640 "$t"
        if cmp -s "$t" "$SECRETS/ad/$1" && [ "$(stat -c %a "$SECRETS/ad/$1")" = 640 ]; then rm -f "$t"; else mv -f "$t" "$SECRETS/ad/$1"; fi
      }
      sed -n 's/^CC_LDAP_BIND_PASSWORD=//p' "$LDAP_ENV" | put bind_password
      put ca.crt < "$TLS_DIR/ca.crt" )
    restore_stack=1
    ldc build ldap >/dev/null 2>&1
    ldc up -d --wait --wait-timeout 120 ldap >/dev/null 2>&1
    ldc up -d --wait --wait-timeout 180 engine >/dev/null 2>&1
    : > "$STATE_DIR/ldap.on"
    trap - EXIT
    echo "test directory ready on ldaps://127.0.0.1:$port (name $host; stack $CC_STACK_NAME); engine restarted with AD login"
    ;;
  down)
    need_env
    ldc rm -sf ldap
    rm -f "$STATE_DIR/ldap.on"
    dc up -d --wait --wait-timeout 180 engine     # back to the Engine without CC_AD_*
    echo "test directory removed; engine restarted without AD login"
    ;;
  reset)
    need_env
    ldc restart ldap
    ldc up -d --wait --wait-timeout 120 ldap
    ;;
  stop)  need_env; ldc stop ldap ;;
  start) need_env; ldc up -d --wait --wait-timeout 120 ldap ;;
  set-uac)
    account "${1:-}"; [[ "${2:-}" =~ ^[0-9]{1,10}$ ]] || { echo "userAccountControl must be a number" >&2; exit 64; }
    ctl set-uac "$1" "$2" ;;
  rename)
    account "${1:-}"; account "${2:-}"
    ctl rename "$1" "$2" ;;
  delete)
    account "${1:-}"
    ctl delete "$1" ;;
  *) echo "usage: ldap-up.sh [up|down|reset|stop|start|set-uac <account> <n>|rename <account> <new>|delete <account>]" >&2; exit 64 ;;
esac
