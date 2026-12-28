#!/usr/bin/env bash
# make env-up: start the isolated S0 stack; generates synthetic test credentials once (0600, gitignored).
. "$(dirname "$0")/lib.sh"
guard_not_production
mkdir -p "$STATE_DIR"; chmod 700 "$STATE_DIR"
if is_engine_stack; then mkdir -p "$CC_EVIDENCE_DIR"; chmod 755 "$CC_EVIDENCE_DIR"; fi   # ADR-0016 §2
if is_engine_stack; then
  # Secret files of this stack's Engine. ADR-0025 §2.1: the key that encrypts integration secrets is a server file, made
  # once and never overwritten or printed (32 random bytes; group-readable because the container reads through the group).
  mkdir -p "$CC_SECRETS_HOST_DIR"; chmod 750 "$CC_SECRETS_HOST_DIR"
  [ -e "$CC_SECRETS_HOST_DIR/master.key" ] || (umask 027; set -C; openssl rand 32 > "$CC_SECRETS_HOST_DIR/master.key")
  chmod 640 "$CC_SECRETS_HOST_DIR/master.key"
fi
if [ ! -f "$ENV_FILE" ]; then
  umask 077
  { echo "CC_SECRET_KEY=$(openssl rand -hex 32)"
    echo "CC_ADMIN_EMAIL=admin@cc-test.invalid"
    echo "CC_ADMIN_PASSWORD=$(openssl rand -base64 18 | tr -d '/+=')Aa1!"
    echo "CC_STACK_NAME=$CC_STACK_NAME"; echo "CC_PLANKA_PORT=$CC_PLANKA_PORT"; } > "$ENV_FILE"
  if is_engine_stack; then   # ADR-0010 §1: synthetic engine/test identities, never real accounts
    ro_pw="$(openssl rand -hex 18)"
    { echo "CC_PLANKA_URL=http://127.0.0.1:$CC_PLANKA_PORT"
      echo "CC_ENGINE_PORT=$CC_ENGINE_PORT"; echo "CC_ENGINE_URL=http://127.0.0.1:$CC_ENGINE_PORT"; echo "CC_ENGINE_DB_PORT=$CC_ENGINE_DB_PORT"
      echo "CC_ENGINE_DB_PASSWORD=$(openssl rand -hex 18)"
      echo "CC_ENGINE_RO_PASSWORD=$ro_pw"
      echo "CC_ENGINE_RO_DSN=postgresql://cc_engine_ro:$ro_pw@127.0.0.1:$CC_ENGINE_DB_PORT/cc_engine"
      echo "CC_OPERATOR_USERNAME=cc_operator"; echo "CC_OPERATOR_PASSWORD=$(openssl rand -hex 12)Aa1!"
      echo "CC_OUTSIDER_USERNAME=cc_outsider"; echo "CC_OUTSIDER_PASSWORD=$(openssl rand -hex 12)Aa1!"
      echo "CC_WEBHOOK_TOKEN=$(openssl rand -hex 24)"; } >> "$ENV_FILE"
  fi
fi
if is_engine_stack; then
  # ADR-0012 §1: synthetic project owner and viewer identities, added to an existing env file when missing (0600 kept)
  # USERADMIN (ADR-0026 §2.1): the stack's standing user administrator. The last active one cannot be removed, so tests
  # that lend the role to another identity can always take it back.
  for r in OWNER VIEWER USERADMIN; do
    grep -q "^CC_${r}_USERNAME=" "$ENV_FILE" || ( umask 077; lc="$(echo "$r" | tr 'A-Z' 'a-z')"
      { echo "CC_${r}_USERNAME=cc_$lc"; echo "CC_${r}_PASSWORD=$(openssl rand -hex 12)Aa1!"; } >> "$ENV_FILE"; )
  done
  # Engine bootstrap (ADR-0010 §1): DBs + Planka first, then schema, CC users, Planka service user + webhook, then the Engine.
  dc up -d --wait planka postgres engine-db
  wait_healthy 240
  ( set -a; . "$ENV_FILE"; set +a
    bash "$CC_ROOT/scripts/engine-admin.sh" migrate >/dev/null
    bash "$CC_ROOT/scripts/engine-admin.sh" ensure-user --username "$CC_OPERATOR_USERNAME" --password-env CC_OPERATOR_PASSWORD >/dev/null
    bash "$CC_ROOT/scripts/engine-admin.sh" ensure-user --username "$CC_OUTSIDER_USERNAME" --password-env CC_OUTSIDER_PASSWORD >/dev/null
    bash "$CC_ROOT/scripts/engine-admin.sh" ensure-user --username "$CC_OWNER_USERNAME" --password-env CC_OWNER_PASSWORD >/dev/null
    bash "$CC_ROOT/scripts/engine-admin.sh" ensure-user --username "$CC_VIEWER_USERNAME" --password-env CC_VIEWER_PASSWORD >/dev/null
    bash "$CC_ROOT/scripts/engine-admin.sh" ensure-user --username "$CC_USERADMIN_USERNAME" --password-env CC_USERADMIN_PASSWORD >/dev/null
    bash "$CC_ROOT/scripts/engine-admin.sh" grant --username "$CC_USERADMIN_USERNAME" --role user_admin >/dev/null
    bash "$CC_ROOT/scripts/engine-admin.sh" bootstrap-planka --webhook-url "http://engine:8000/api/v1/integrations/planka/webhook" >/dev/null
    # the human who drags cards in the Planka UI acts as the CC operator (ADR-0010 §3 step 4; internal review S1)
    bash "$CC_ROOT/scripts/engine-admin.sh" link-planka-user --username "$CC_OPERATOR_USERNAME" --planka-identifier "$CC_ADMIN_EMAIL" >/dev/null )
  # web assets must be world-readable in the image (the Engine runs as uid 10001), whatever umask the caller has
  ( umask 022; cd "$CC_ROOT" && npm run -s build:web >/dev/null )
  # Label the image with the commit it was built from; run-suite refuses evidence runs on any other image.
  src=unknown; [ -z "$(git -C "$CC_ROOT" status --porcelain -- . 2>/dev/null)" ] && src="$(git -C "$CC_ROOT" rev-parse HEAD)"
  dc build --build-arg CC_SOURCE_SHA="$src" engine
  dc up -d --wait --wait-timeout 180 engine
  echo "engine ready on http://127.0.0.1:${CC_ENGINE_PORT:-47210} (stack $CC_STACK_NAME)"
else
  dc up -d --wait
  wait_healthy 240
fi
echo "planka ready on http://127.0.0.1:$CC_PLANKA_PORT (stack $CC_STACK_NAME)"
