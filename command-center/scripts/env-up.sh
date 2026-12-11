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
fi
dc up -d --wait
wait_healthy 240
echo "planka ready on http://127.0.0.1:$CC_PLANKA_PORT (stack $CC_STACK_NAME)"
