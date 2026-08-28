#!/usr/bin/env bash
set -eu
ENV_FILE="${1:-/home/clab/eda-alarm-watch/.env}"
set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

URL="${EDA_HOST}/core/httpproxy/v1/keycloak/realms/eda/protocol/openid-connect/token"

test_grant() {
  local client="$1" secret="$2" user="$3" pass="$4"
  echo "=== client=$client user=$user ==="
  curl -sk -X POST "$URL" \
    -d "grant_type=password" \
    -d "client_id=$client" \
    -d "client_secret=$secret" \
    -d "username=$user" \
    -d "password=$pass" \
    -d "scope=openid" | head -c 300
  echo
}

test_grant "$EDA_CLIENT_ID" "$EDA_CLIENT_SECRET" "$EDA_USERNAME" "$EDA_PASSWORD"
test_grant "eda" "$EDA_CLIENT_SECRET" "admin" "admin"
