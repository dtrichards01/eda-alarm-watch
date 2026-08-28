#!/usr/bin/env bash
set -eu
source /home/clab/eda-alarm-watch/.env
URL="${EDA_HOST}/core/httpproxy/v1/keycloak/realms/eda/protocol/openid-connect/token"
try() {
  echo "=== $1 ==="
  curl -sk -X POST "$URL" \
    -d "grant_type=password" \
    -d "client_id=$2" \
    -d "client_secret=$3" \
    -d "username=$4" \
    -d "password=$5" \
    -d "scope=openid" | head -c 300
  echo
}
try "eda-mcp + eda-mcp-agent" "$EDA_CLIENT_ID" "$EDA_CLIENT_SECRET" "$EDA_USERNAME" "$EDA_PASSWORD"
try "eda-mcp + admin" "$EDA_CLIENT_ID" "$EDA_CLIENT_SECRET" "admin" "admin"
try "eda-mcp + admin Nokia1!" "$EDA_CLIENT_ID" "$EDA_CLIENT_SECRET" "admin" "Nokia1!"
