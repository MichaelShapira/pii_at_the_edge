#!/bin/bash
# End-to-end test of the CloudFront signing chain.
#
# Pulls the private PEM from Secrets Manager, derives its public half,
# compares it to whatever CloudFront has stored as the current public
# key, then constructs a minimal signed-cookie policy locally and
# verifies it against a HEAD of the distribution.
#
# Requires: openssl, python3, curl, aws CLI with creds in the env.

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
SECRET_NAME="${SECRET_NAME:-pii/model-signer-private-key}"
DOMAIN="${DOMAIN:-d2kpodfeszk80n.cloudfront.net}"

# 1. Determine which PublicKey the signer Lambda is configured to send.
SIGNER_FN=$(aws cloudformation describe-stack-resources \
  --region "$REGION" --stack-name PiiModelHosting \
  --query "StackResources[?LogicalResourceId=='SignerFnD7A9B440'].PhysicalResourceId" \
  --output text)
SIGNER_PK_ID=$(aws lambda get-function-configuration --region "$REGION" \
  --function-name "$SIGNER_FN" --query 'Environment.Variables.PUBLIC_KEY_ID' --output text)
echo "Signer Lambda advertises PUBLIC_KEY_ID = $SIGNER_PK_ID"

# 2. Fetch the CloudFront-stored public PEM for that key id.
CF_PUB_PEM_FILE=$(mktemp)
trap 'rm -f "$CF_PUB_PEM_FILE" "$PRIV_FILE" "$DERIVED_PUB_FILE"' EXIT
aws cloudfront get-public-key --region "$REGION" --id "$SIGNER_PK_ID" \
  --query 'PublicKey.PublicKeyConfig.EncodedKey' --output text > "$CF_PUB_PEM_FILE"
echo "CloudFront public key (first line): $(head -2 "$CF_PUB_PEM_FILE" | tail -1)"

# 3. Fetch the private PEM from Secrets Manager, derive the public half.
PRIV_FILE=$(mktemp)
DERIVED_PUB_FILE=$(mktemp)
aws secretsmanager get-secret-value --region "$REGION" --secret-id "$SECRET_NAME" \
  --query 'SecretString' --output text > "$PRIV_FILE"
openssl pkey -in "$PRIV_FILE" -pubout -out "$DERIVED_PUB_FILE"
echo "Derived public key  (first line): $(head -2 "$DERIVED_PUB_FILE" | tail -1)"

# 4. Compare using md5 of canonicalized content. Avoids all whitespace traps.
CF_MD5=$(openssl pkey -pubin -in "$CF_PUB_PEM_FILE" -outform DER 2>/dev/null | md5)
DR_MD5=$(openssl pkey -pubin -in "$DERIVED_PUB_FILE" -outform DER 2>/dev/null | md5)
echo "CloudFront pub DER md5: $CF_MD5"
echo "Derived   pub DER md5: $DR_MD5"
if [ "$CF_MD5" = "$DR_MD5" ]; then
  echo "✅ Private and CloudFront public are a MATCHING pair."
else
  echo "❌ Private/public MISMATCH — signer is using the wrong key!"
  exit 1
fi

# 5. Build a minimal signed policy + signature locally and try a HEAD.
EXPIRES=$(( $(date +%s) + 3600 ))
POLICY='{"Statement":[{"Resource":"https://'$DOMAIN'/browser-model/*","Condition":{"DateLessThan":{"AWS:EpochTime":'$EXPIRES'}}}]}'
echo "Policy: $POLICY"

POLICY_B64=$(printf '%s' "$POLICY" | openssl base64 -A | tr '+=/' '-_~')
SIGNATURE_B64=$(printf '%s' "$POLICY" | openssl dgst -sha1 -sign "$PRIV_FILE" | openssl base64 -A | tr '+=/' '-_~')

echo
echo "=== HEAD request with manually minted cookies ==="
curl -sS -I \
  --cookie "CloudFront-Policy=$POLICY_B64" \
  --cookie "CloudFront-Signature=$SIGNATURE_B64" \
  --cookie "CloudFront-Key-Pair-Id=$SIGNER_PK_ID" \
  "https://$DOMAIN/browser-model/privacy-filter-ft/config.json" 2>&1 | head -20
