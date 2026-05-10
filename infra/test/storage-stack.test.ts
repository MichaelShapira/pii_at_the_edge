import { describe, test, expect } from 'vitest';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { StorageStack } from '../lib/storage-stack';

/**
 * Snapshot + structural tests for the storage stack.
 *
 * Requirements:
 *  - 8.1: data at rest encrypted with a customer-managed KMS key
 *  - 8.2: block all public access on the findings bucket
 *  - 8.3: KMS key rotation enabled with an alias
 *  - 8.4: deny unencrypted PutObject
 */

function synth(): Template {
  const app = new cdk.App();
  const stack = new StorageStack(app, 'TestStorage', {
    env: { account: '111111111111', region: 'us-east-1' },
  });
  return Template.fromStack(stack);
}

describe('StorageStack', () => {
  test('synth matches snapshot', () => {
    expect(synth().toJSON()).toMatchSnapshot();
  });

  test('provisions a customer-managed KMS CMK with alias/pii-findings and rotation', () => {
    const template = synth();
    template.resourceCountIs('AWS::KMS::Key', 1);
    template.hasResourceProperties('AWS::KMS::Key', {
      EnableKeyRotation: true,
    });
    template.resourceCountIs('AWS::KMS::Alias', 1);
    template.hasResourceProperties('AWS::KMS::Alias', {
      AliasName: 'alias/pii-findings',
    });
  });

  test('findings bucket has SSE-KMS, versioning, and block-all-public-access', () => {
    const template = synth();

    // Two buckets: findings + access log.
    template.resourceCountIs('AWS::S3::Bucket', 2);

    // Findings bucket: SSE-KMS with a bucket key + versioning + BPA.
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketEncryption: {
        ServerSideEncryptionConfiguration: Match.arrayWith([
          Match.objectLike({
            BucketKeyEnabled: true,
            ServerSideEncryptionByDefault: {
              SSEAlgorithm: 'aws:kms',
              KMSMasterKeyID: Match.anyValue(),
            },
          }),
        ]),
      },
      VersioningConfiguration: { Status: 'Enabled' },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
  });

  test('findings bucket has lifecycle transition to Intelligent-Tiering at 30 days', () => {
    const template = synth();
    template.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({
            Status: 'Enabled',
            Transitions: Match.arrayWith([
              Match.objectLike({
                StorageClass: 'INTELLIGENT_TIERING',
                TransitionInDays: 30,
              }),
            ]),
          }),
        ]),
      },
    });
  });

  test('findings bucket has a deny-unencrypted-put policy and TLS-only enforcement', () => {
    const template = synth();

    // Collect all bucket-policy statements and confirm the required ones are present.
    const policies = template.findResources('AWS::S3::BucketPolicy');
    const statements: unknown[] = [];
    for (const policy of Object.values(policies)) {
      const doc = (policy as { Properties: { PolicyDocument: { Statement: unknown[] } } })
        .Properties.PolicyDocument.Statement;
      statements.push(...doc);
    }

    const hasDenyUnencrypted = statements.some((s) => {
      const st = s as {
        Effect?: string;
        Action?: string | string[];
        Condition?: Record<string, Record<string, string>>;
      };
      return (
        st.Effect === 'Deny' &&
        (st.Action === 's3:PutObject' ||
          (Array.isArray(st.Action) && st.Action.includes('s3:PutObject'))) &&
        !!st.Condition?.StringNotEquals?.['s3:x-amz-server-side-encryption']
      );
    });
    expect(hasDenyUnencrypted).toBe(true);

    const hasTlsOnly = statements.some((s) => {
      const st = s as {
        Effect?: string;
        Condition?: { Bool?: Record<string, string | boolean> };
      };
      return (
        st.Effect === 'Deny' &&
        (st.Condition?.Bool?.['aws:SecureTransport'] === 'false' ||
          st.Condition?.Bool?.['aws:SecureTransport'] === false)
      );
    });
    expect(hasTlsOnly).toBe(true);
  });

  test('uses a separate access-log bucket wired to the findings bucket', () => {
    const template = synth();
    template.hasResourceProperties('AWS::S3::Bucket', {
      LoggingConfiguration: Match.objectLike({
        LogFilePrefix: 'findings-access/',
      }),
    });
  });

  test('emits CloudFormation outputs for bucket name, bucket ARN, and key ARN', () => {
    const template = synth();
    template.hasOutput('FindingsBucketName', {});
    template.hasOutput('FindingsBucketArn', {});
    template.hasOutput('FindingsKeyArn', {});
  });
});
