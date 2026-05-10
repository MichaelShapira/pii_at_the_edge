#!/bin/bash
# Diagnose the model signer key pipeline end to end.
# Run from a shell with read-only AWS creds for account 346399954218.
# Safe — all operations are describe/get.

set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
STACK="${STACK:-PiiModelHosting}"
SECRET_NAME="${SECRET_NAME:-pii/model-signer-private-key}"

echo "=== 1. Stack outputs ==="
aws cloudformation describe-stacks \
  --region "$REGION" --stack-name "$STACK" \
  --query 'Stacks[0].Outputs' --output table

echo
echo "=== 2. Secrets Manager — private key present? ==="
aws secretsmanager describe-secret \
  --region "$REGION" --secret-id "$SECRET_NAME" \
  --query '{name:Name,arn:ARN,lastChanged:LastChangedDate}' --output table

# Peek at the first line of the PEM without dumping the whole private key.
aws secretsmanager get-secret-value \
  --region "$REGION" --secret-id "$SECRET_NAME" \
  --query 'SecretString' --output text 2>/dev/null | head -1 || echo "FAILED TO READ"

echo
echo "=== 3. CloudFront public keys ==="
aws cloudfront list-public-keys --region "$REGION" \
  --query 'PublicKeyList.Items[].{id:Id,name:Name,created:CreatedTime}' --output table

# Pull the first 3 lines of every public key PEM so you can spot the placeholder.
for id in $(aws cloudfront list-public-keys --region "$REGION" \
  --query 'PublicKeyList.Items[].Id' --output text); do
  echo "--- PublicKey $id ---"
  aws cloudfront get-public-key --region "$REGION" --id "$id" \
    --query 'PublicKey.PublicKeyConfig.EncodedKey' --output text | head -4
done

echo
echo "=== 4. Distribution status (Deployed vs InProgress) ==="
DIST_ID=$(aws cloudformation describe-stack-resources \
  --region "$REGION" --stack-name "$STACK" \
  --query "StackResources[?ResourceType=='AWS::CloudFront::Distribution'].PhysicalResourceId" \
  --output text)
echo "Distribution: $DIST_ID"
aws cloudfront get-distribution --region "$REGION" --id "$DIST_ID" \
  --query '{status:Distribution.Status,lastModified:Distribution.LastModifiedTime,trustedKeyGroups:Distribution.DistributionConfig.DefaultCacheBehavior.TrustedKeyGroups}' \
  --output json

echo
echo "=== 5. S3 — does the probe object exist? ==="
BUCKET=$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='ModelHostingBucketName'].OutputValue" --output text)
echo "Bucket: $BUCKET"
aws s3api head-object --region "$REGION" \
  --bucket "$BUCKET" --key "browser-model/privacy-filter-ft/config.json" \
  --output table 2>&1 || echo "HEAD failed — object probably missing."

echo
echo "=== 6. Quick HEAD of CloudFront (unsigned — expect 403) ==="
DOMAIN=$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='ModelCloudFrontDomain'].OutputValue" --output text)
curl -I "https://${DOMAIN}/browser-model/privacy-filter-ft/config.json" 2>&1 | head -20
