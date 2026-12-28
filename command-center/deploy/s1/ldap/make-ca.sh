#!/usr/bin/env bash
# Test CA and LDAPS server certificate for the test directory (ADR-0023 §2.7). Idempotent; never prints key material.
#   make-ca.sh <dir> <server-name>
# Writes <dir>/ca.crt, ca.key, ldap.crt, ldap.key. The certificate names <server-name> and `localhost` (DNS names only: an
# IP address such as 127.0.0.1 is deliberately absent, which is what the host-name-mismatch test connects to).
# The CA is trusted by nothing except the test Engine, which gets ca.crt as CC_AD_CA_FILE.
set -euo pipefail
dir="${1:?usage: make-ca.sh <dir> <server-name>}"; name="${2:?usage: make-ca.sh <dir> <server-name>}"
[[ "$name" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || { echo "bad server name" >&2; exit 64; }
mkdir -p "$dir"; chmod 700 "$dir"
umask 077
if [ ! -f "$dir/ca.crt" ] || [ ! -f "$dir/ldap.crt" ] || [ ! -f "$dir/ldap.key" ]; then
  openssl req -x509 -newkey rsa:3072 -nodes -days 825 -subj "/CN=CC Test LDAP CA (test stacks only, trusted nowhere else)" \
    -keyout "$dir/ca.key" -out "$dir/ca.crt" -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj "/CN=$name" -keyout "$dir/ldap.key" -out "$dir/ldap.csr" 2>/dev/null
  printf 'subjectAltName=DNS:%s,DNS:localhost\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' "$name" > "$dir/ldap.ext"
  openssl x509 -req -in "$dir/ldap.csr" -CA "$dir/ca.crt" -CAkey "$dir/ca.key" -CAcreateserial -days 825 \
    -extfile "$dir/ldap.ext" -out "$dir/ldap.crt" 2>/dev/null
  rm -f "$dir/ldap.csr" "$dir/ldap.ext" "$dir/ca.srl"
fi
# ca.key and ldap.key stay 0600 in a 0700 directory; the container's entrypoint (root) copies the server pair for slapd
chmod 644 "$dir/ca.crt" "$dir/ldap.crt"
