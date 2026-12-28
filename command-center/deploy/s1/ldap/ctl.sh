#!/bin/sh
# Inside the test directory container: change a synthetic account the way an AD administrator would (D7-004, D7-005).
#   ctl.sh set-uac <account> <value>     userAccountControl (512 enabled, 514 disabled)
#   ctl.sh rename  <account> <new-name>  new sAMAccountName, same entry and objectGUID
#   ctl.sh delete  <account>
#   ctl.sh ready                          exit 0 when LDAPS answers with the expected certificate (healthcheck)
# Arguments are validated by scripts/ldap-up.sh and again here. Never prints a password.
set -eu
BASE="dc=cctest,dc=invalid"
URI="ldapi://%2Frun%2Fcc-ldap%2Fldapi"
name_ok() { case "$1" in ""|*[!a-z0-9]*) echo "bad account name" >&2; exit 64 ;; esac; }
admin() { "$@" -x -H "$URI" -D "cn=admin,$BASE" -y /run/cc-ldap/admin.pw; }
dn_of() {
  dn="$(admin ldapsearch -LLL -o ldif-wrap=no -b "ou=people,$BASE" "(sAMAccountName=$1)" dn | sed -n 's/^dn: //p')"
  [ -n "$dn" ] || { echo "no such account" >&2; exit 1; }
  printf '%s' "$dn"
}
case "${1:-}" in
  set-uac)
    name_ok "${2:-}"; case "${3:-}" in ""|*[!0-9]*) echo "bad value" >&2; exit 64 ;; esac
    printf 'dn: %s\nchangetype: modify\nreplace: userAccountControl\nuserAccountControl: %s\n' "$(dn_of "$2")" "$3" | admin ldapmodify >/dev/null ;;
  rename)
    name_ok "${2:-}"; name_ok "${3:-}"
    printf 'dn: %s\nchangetype: modify\nreplace: sAMAccountName\nsAMAccountName: %s\n' "$(dn_of "$2")" "$3" | admin ldapmodify >/dev/null ;;
  delete)
    name_ok "${2:-}"
    admin ldapdelete "$(dn_of "$2")" >/dev/null ;;
  ready)
    LDAPTLS_CACERT=/certs/ca.crt ldapsearch -x -LLL -H "ldaps://$(hostname):636" -b "" -s base namingContexts >/dev/null 2>&1 ;;
  *) echo "usage: ctl.sh set-uac|rename|delete|ready ..." >&2; exit 64 ;;
esac
