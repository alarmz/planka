#!/bin/sh
# Test directory (ADR-0023 §2.7): built from the seed on EVERY start (config and data live on tmpfs), so a restart is a reset.
# Starts as root only to read the mounted certificate and bind port 636; slapd then runs as the unprivileged openldap user.
# Never prints a password.
set -eu
umask 077
RUN=/run/cc-ldap
DATA=/var/lib/cc-ldap
: "${CC_LDAP_ADMIN_PASSWORD:?not set (run scripts/ldap-up.sh)}"
: "${CC_LDAP_BIND_PASSWORD:?not set (run scripts/ldap-up.sh)}"
: "${CC_LDAP_USER_PASSWORD:?not set (run scripts/ldap-up.sh)}"
[ -r /certs/ldap.crt ] && [ -r /certs/ldap.key ] || { echo "certificate missing in /certs (run scripts/ldap-up.sh)" >&2; exit 2; }
rm -rf "${DATA:?}"/* "${RUN:?}"/*
cp /certs/ldap.crt "$RUN/ldap.crt"
cp /certs/ldap.key "$RUN/ldap.key"

hash_of() {   # hash_of <password>: the password goes through a file, never argv
  printf '%s' "$1" > "$RUN/.pw"
  slappasswd -n -T "$RUN/.pw"
  rm -f "$RUN/.pw"
}
admin_hash="$(hash_of "$CC_LDAP_ADMIN_PASSWORD")"
bind_hash="$(hash_of "$CC_LDAP_BIND_PASSWORD")"
user_hash="$(hash_of "$CC_LDAP_USER_PASSWORD")"
printf '%s' "$CC_LDAP_ADMIN_PASSWORD" > "$RUN/admin.pw"   # for ctl.sh (root only, tmpfs)

# SSHA hashes are base64 (may contain / + =) but never '|'
sed "s|@ADMIN_HASH@|$admin_hash|" /opt/cc-ldap/slapd.conf.tmpl > "$RUN/slapd.conf"
sed -e "s|@BIND_HASH@|$bind_hash|" -e "s|@USER_HASH@|$user_hash|" /opt/cc-ldap/users.ldif > "$RUN/seed.ldif"
slapadd -f "$RUN/slapd.conf" -l "$RUN/seed.ldif"
rm -f "$RUN/seed.ldif"
chown -R openldap:openldap "$DATA" "$RUN"
chown root:root "$RUN/admin.pw"

# ldaps:/// only: there is no plain-LDAP listener to fall back to. ldapi is the local admin socket used by ctl.sh.
exec slapd -d 0 -u openldap -g openldap -f "$RUN/slapd.conf" -h "ldaps:/// ldapi://%2Frun%2Fcc-ldap%2Fldapi"
