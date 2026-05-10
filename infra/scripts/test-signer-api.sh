#!/bin/bash
# Call the signer API with a real Cognito ID token and curl CloudFront
# with the returned cookies. Mirrors the extension's flow exactly.

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
DOMAIN="${DOMAIN:-d2kpodfeszk80n.cloudfront.net}"
USER_POOL_ID="${USER_POOL_ID:-us-east-1_bLWHVWlnW}"
CLIENT_ID="${CLIENT_ID:-7h37k6ni8c5k3otip8n1e1282o}"
USERNAME="${USERNAME:-michshap}"
PASSWORD="${PASSWORD:?set PASSWORD to the user's password}"
SIGNER_API="${SIGNER_API:-https://qyfj38ifmj.execute-api.us-east-1.amazonaws.com/prod}"

# 1. Sign in to get an ID token.
ID_TOKEN=$(aws cognito-idp admin-initiate-auth \
  --region "$REGION" \
  --user-pool-id "$USER_POOL_ID" \
  --client-id "$CLIENT_ID" \
  --auth-flow ADMIN_USER_PASSWORD_AUTH \
  --auth-parameters "USERNAME=$USERNAME,PASSWORD=$PASSWORD" \
  --query 'AuthenticationResult.IdToken' --output text)
echo "Got ID token (len ${#ID_TOKEN})"

# 2. Call signer API.
COOKIES_JSON=$(curl -sS -H "Authorization: $ID_TOKEN" "$SIGNER_API/sign-cookies")
echo "Signer response:"
echo "$COOKIES_JSON" | python3 -m json.tool

POLICY=$(echo "$COOKIES_JSON" | python3 -c 'import json,sys;print(json.load(sys.stdin)["cookies"]["CloudFront-Policy"])')
SIGNATURE=$(echo "$COOKIES_JSON" | python3 -c 'import json,sys;print(json.load(sys.stdin)["cookies"]["CloudFront-Signature"])')
KEY_PAIR_ID=$(echo "$COOKIES_JSON" | python3 -c 'import json,sys;print(json.load(sys.stdin)["cookies"]["CloudFront-Key-Pair-Id"])')

echo
echo "=== HEAD with signer-minted cookies ==="
curl -sS -I \
  --cookie "CloudFront-Policy=$POLICY" \
  --cookie "CloudFront-Signature=$SIGNATURE" \
  --cookie "CloudFront-Key-Pair-Id=$KEY_PAIR_ID" \
  "https://$DOMAIN/browser-model/privacy-filter-ft/config.json" 2>&1 | head -15
