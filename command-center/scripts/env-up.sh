#!/usr/bin/env bash
# make env-up: start the isolated S0 stack; generates synthetic test credentials once (0600, gitignored).
. "$(dirname "$0")/lib.sh"
guard_not_production
mkdir -p "$STATE_DIR"; chmod 700 "$STATE_DIR"
if [ ! -f "$ENV_FILE" ]; then
  umask 077
  { echo "CC_SECRET_KEY=$(openssl rand -hex 32)"
    echo "CC_ADMIN_EMAIL=admin@cc-test.invalid"
    echo "CC_ADMIN_PASSWORD=$(openssl rand -base64 18 | tr -d '/+=')Aa1!"
    echo "CC_STACK_NAME=$CC_STACK_NAME"; echo "CC_PLANKA_PORT=$CC_PLANKA_PORT"; } > "$ENV_FILE"
  if [ "$CC_STAGE" = S1 ]; then   # ADR-0010 §1: synthetic engine/test identities, never real accounts
    ro_pw="$(openssl rand -hex 18)"
    { echo "CC_PLANKA_URL=http://127.0.0.1:$CC_PLANKA_PORT"
      echo "CC_ENGINE_PORT=47210"; echo "CC_ENGINE_URL=http://127.0.0.1:47210"; echo "CC_ENGINE_DB_PORT=47211"
      echo "CC_ENGINE_DB_PASSWORD=$(openssl rand -hex 18)"
      echo "CC_ENGINE_RO_PASSWORD=$ro_pw"
      echo "CC_ENGINE_RO_DSN=postgresql://cc_engine_ro:$ro_pw@127.0.0.1:47211/cc_engine"
      echo "CC_OPERATOR_USERNAME=cc_operator"; echo "CC_OPERATOR_PASSWORD=$(openssl rand -hex 12)Aa1!"
      echo "CC_OUTSIDER_USERNAME=cc_outsider"; echo "CC_OUTSIDER_PASSWORD=$(openssl rand -hex 12)Aa1!"
      echo "CC_WEBHOOK_TOKEN=$(openssl rand -hex 24)"; } >> "$ENV_FILE"
  fi
fi
dc up -d --wait
wait_healthy 240
echo "planka ready on http://127.0.0.1:$CC_PLANKA_PORT (stack $CC_STACK_NAME)"
