import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export interface StorageStackProps extends cdk.StackProps {}

/**
 * Provisions the durable storage layer for the PII detection extension:
 *
 *  - A customer-managed KMS CMK aliased `alias/pii-findings` with rotation
 *    enabled (Req 8.1, 8.3).
 *  - A separate S3 access-log bucket (SSE-S3, BPA) so the findings bucket
 *    can log server access without circular logging.
 *  - The `findings` bucket: versioned, SSE-KMS with the CMK, Bucket Keys
 *    enabled, block-all-public-access, TLS-only, access logging to the
 *    log bucket, and a lifecycle rule transitioning objects to
 *    Intelligent-Tiering at 30 days (Req 8.1, 8.2, 8.4, 8.5).
 *  - A deny-unencrypted-put bucket policy that rejects any `s3:PutObject`
 *    where `s3:x-amz-server-side-encryption` != `aws:kms` (Req 8.4).
 */
export class StorageStack extends cdk.Stack {
  public readonly findingsBucket: s3.IBucket;
  public readonly findingsKey: kms.IKey;
  public readonly accessLogBucket: s3.IBucket;

  constructor(scope: Construct, id: string, props?: StorageStackProps) {
    super(scope, id, props);

    // Customer-managed KMS CMK used for SSE-KMS on the findings bucket.
    const findingsKey = new kms.Key(this, 'FindingsKey', {
      alias: 'alias/pii-findings',
      description: 'Customer-managed CMK for the PII findings S3 bucket',
      enableKeyRotation: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.findingsKey = findingsKey;

    // Separate access-log bucket. Kept SSE-S3 to avoid cross-bucket KMS
    // complications when S3's log delivery principal writes logs.
    const accessLogBucket = new s3.Bucket(this, 'AccessLogBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      versioned: false,
      enforceSSL: true,
      autoDeleteObjects: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.accessLogBucket = accessLogBucket;

    // Findings bucket. Versioned, SSE-KMS with the CMK, TLS-only, BPA,
    // access-logged to the log bucket, lifecycle → Intelligent-Tiering
    // at 30 days.
    const findingsBucket = new s3.Bucket(this, 'FindingsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: findingsKey,
      bucketKeyEnabled: true,
      versioned: true,
      enforceSSL: true,
      autoDeleteObjects: true,
      serverAccessLogsBucket: accessLogBucket,
      serverAccessLogsPrefix: 'findings-access/',
      lifecycleRules: [
        {
          id: 'transition-to-intelligent-tiering',
          enabled: true,
          transitions: [
            {
              storageClass: s3.StorageClass.INTELLIGENT_TIERING,
              transitionAfter: cdk.Duration.days(30),
            },
          ],
        },
      ],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.findingsBucket = findingsBucket;

    // Deny any PutObject that isn't SSE-KMS encrypted (Req 8.4).
    findingsBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'DenyUnencryptedObjectUploads',
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ['s3:PutObject'],
        resources: [findingsBucket.arnForObjects('*')],
        conditions: {
          StringNotEquals: {
            's3:x-amz-server-side-encryption': 'aws:kms',
          },
        },
      }),
    );

    // Also deny uploads that don't specify the CMK, belt-and-braces.
    findingsBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'DenyWrongKmsKey',
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ['s3:PutObject'],
        resources: [findingsBucket.arnForObjects('*')],
        conditions: {
          StringNotEqualsIfExists: {
            's3:x-amz-server-side-encryption-aws-kms-key-id': findingsKey.keyArn,
          },
        },
      }),
    );

    new cdk.CfnOutput(this, 'FindingsBucketName', {
      value: findingsBucket.bucketName,
      description: 'Name of the findings S3 bucket',
    });
    new cdk.CfnOutput(this, 'FindingsBucketArn', {
      value: findingsBucket.bucketArn,
      description: 'ARN of the findings S3 bucket',
    });
    new cdk.CfnOutput(this, 'FindingsKeyArn', {
      value: findingsKey.keyArn,
      description: 'ARN of the findings KMS CMK',
    });
  }
}
