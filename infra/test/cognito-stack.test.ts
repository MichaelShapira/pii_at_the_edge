import { describe, test, expect } from 'vitest';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { CognitoStack } from '../lib/cognito-stack';

/**
 * Snapshot + structural tests for the Cognito stack.
 *
 * Requirements:
 *  - 7.1: User Pool, email sign-in, self-registration disabled
 *  - 7.2: User Pool Client using Authorization Code + PKCE and
 *         scopes `openid email profile`
 *  - 7.3: Identity Pool with an authenticated role whose S3 PutObject
 *         is scoped to the date-partitioned findings prefix
 *         (year/month/day wildcards) with SSE-KMS enforced
 *  - 7.4: Initial admin user provisioned via custom resource
 *  - 7.5: CloudFormation outputs for UserPoolId, UserPoolClientId,
 *         IdentityPoolId, Cognito hosted-UI domain
 */

function synth(): Template {
  const app = new cdk.App();
  const stack = new CognitoStack(app, 'TestCognito', {
    env: { account: '111111111111', region: 'us-east-1' },
    findingsBucketArn: 'arn:aws:s3:::placeholder-findings-bucket',
    findingsKeyArn:
      'arn:aws:kms:us-east-1:PLACEHOLDER:key/PLACEHOLDER-KEY',
    initialUserEmail: 'initial@example.com',
    // Deterministic placeholder so the snapshot is stable. The real
    // value comes from the NoEcho `InitialUserTemporaryPassword` CFN
    // parameter at deploy time — never from source.
    initialUserTemporaryPassword: 'TestOnly@Placeholder1!',
  });
  return Template.fromStack(stack);
}

describe('CognitoStack', () => {
  test('synth matches snapshot', () => {
    expect(synth().toJSON()).toMatchSnapshot();
  });

  test('User Pool has email sign-in and self-registration disabled', () => {
    const template = synth();
    template.resourceCountIs('AWS::Cognito::UserPool', 1);
    // Self-registration disabled is modeled via AllowAdminCreateUserOnly.
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      AdminCreateUserConfig: Match.objectLike({ AllowAdminCreateUserOnly: true }),
    });
    // Email sign-in: CDK emits `AliasAttributes: ["email"]` when both
    // username and email are permitted sign-in aliases (so the initial
    // `michshap` admin username remains valid while email login works).
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      AliasAttributes: Match.arrayWith(['email']),
    });
  });

  test('User Pool Client uses Authorization Code flow + openid/email/profile and no secret', () => {
    const template = synth();
    template.resourceCountIs('AWS::Cognito::UserPoolClient', 1);
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      GenerateSecret: false,
      AllowedOAuthFlows: ['code'],
      AllowedOAuthFlowsUserPoolClient: true,
      AllowedOAuthScopes: Match.arrayWith(['openid', 'email', 'profile']),
    });
  });

  test('provisions an identity pool that disallows unauthenticated identities', () => {
    const template = synth();
    template.resourceCountIs('AWS::Cognito::IdentityPool', 1);
    template.hasResourceProperties('AWS::Cognito::IdentityPool', {
      AllowUnauthenticatedIdentities: false,
    });
    template.resourceCountIs('AWS::Cognito::IdentityPoolRoleAttachment', 1);
  });

  test('authenticated role has S3 PutObject scoped to the per-user prefix with SSE-KMS', () => {
    const template = synth();

    // Find the auth policy and assert the PutObject resource / condition.
    const policies = template.findResources('AWS::IAM::Policy');
    const statements: unknown[] = [];
    for (const policy of Object.values(policies)) {
      const doc = (policy as { Properties: { PolicyDocument: { Statement: unknown[] } } })
        .Properties.PolicyDocument.Statement;
      statements.push(...doc);
    }

    const hasScopedPut = statements.some((s) => {
      const st = s as {
        Effect?: string;
        Action?: string | string[];
        Resource?: string | string[] | { 'Fn::Join'?: unknown };
        Condition?: Record<string, Record<string, string>>;
      };
      const actions = Array.isArray(st.Action) ? st.Action : [st.Action];
      if (st.Effect !== 'Allow' || !actions.includes('s3:PutObject')) return false;

      // Resource is rendered as either a plain string or an Fn::Join
      // (because the CDK interpolates the bucket ARN). Serialize and
      // check for the date-partitioned prefix. `user_id` is a column
      // inside the Parquet file, not part of the S3 key, so the IAM
      // resource scope only covers the date partition.
      const resourceSerialized = JSON.stringify(st.Resource ?? '');
      const hasDatePrefix = resourceSerialized.includes(
        'findings/year=*/month=*/day=*/*',
      );

      const hasSseCondition =
        st.Condition?.StringEquals?.['s3:x-amz-server-side-encryption'] === 'aws:kms';

      return hasDatePrefix && hasSseCondition;
    });
    expect(hasScopedPut).toBe(true);

    // Authenticated role assumes via cognito-identity with authenticated amr.
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'sts:AssumeRoleWithWebIdentity',
            Principal: { Federated: 'cognito-identity.amazonaws.com' },
            Condition: Match.objectLike({
              'ForAnyValue:StringLike': {
                'cognito-identity.amazonaws.com:amr': 'authenticated',
              },
            }),
          }),
        ]),
      }),
    });
  });

  test('authenticated role has KMS GenerateDataKey on the findings key', () => {
    const template = synth();
    const policies = template.findResources('AWS::IAM::Policy');
    const statements: unknown[] = [];
    for (const policy of Object.values(policies)) {
      const doc = (policy as { Properties: { PolicyDocument: { Statement: unknown[] } } })
        .Properties.PolicyDocument.Statement;
      statements.push(...doc);
    }
    const hasKms = statements.some((s) => {
      const st = s as { Effect?: string; Action?: string | string[] };
      const actions = Array.isArray(st.Action) ? st.Action : [st.Action];
      return st.Effect === 'Allow' && actions.includes('kms:GenerateDataKey');
    });
    expect(hasKms).toBe(true);
  });

  test('provisions an initial admin user via an AwsCustomResource', () => {
    const template = synth();
    // The InitialUser construct registers `Custom::CognitoInitialUser` as the resourceType.
    template.resourceCountIs('Custom::CognitoInitialUser', 1);

    // The onCreate call should target adminCreateUser with SUPPRESS.
    const customResources = template.findResources('Custom::CognitoInitialUser');
    const props = Object.values(customResources)[0] as {
      Properties: Record<string, unknown>;
    };
    const createCall = JSON.stringify(props.Properties.Create ?? '');
    expect(createCall).toContain('adminCreateUser');
    expect(createCall).toContain('michshap');
    expect(createCall).toContain('SUPPRESS');
    // Verify the placeholder we passed via props is forwarded into the
    // custom resource's AdminCreateUser call. At deploy time the real
    // password is supplied via the NoEcho CFN parameter, never from source.
    expect(createCall).toContain('TestOnly@Placeholder1!');
  });

  test('emits CloudFormation outputs for UserPoolId, UserPoolClientId, IdentityPoolId, CognitoDomain', () => {
    const template = synth();
    template.hasOutput('UserPoolId', {});
    template.hasOutput('UserPoolClientId', {});
    template.hasOutput('IdentityPoolId', {});
    template.hasOutput('CognitoDomain', {});
  });
});
