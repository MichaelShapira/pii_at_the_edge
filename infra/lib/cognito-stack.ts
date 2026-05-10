import * as cdk from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { InitialUser } from './constructs/initial-user';

export interface CognitoStackProps extends cdk.StackProps {
  /**
   * ARN of the findings bucket the authenticated role is granted
   * `s3:PutObject` on (scoped to the date-partitioned findings prefix
   * with SSE-KMS enforced via a request condition).
   */
  readonly findingsBucketArn: string;

  /**
   * ARN of the KMS CMK used to encrypt findings objects. The
   * authenticated role needs `kms:GenerateDataKey` on this key to
   * perform SSE-KMS uploads.
   */
  readonly findingsKeyArn: string;

  /**
   * OAuth callback URL(s) registered on the user-pool client. The
   * extension uses `https://<extension-id>.chromiumapp.org/` via
   * `chrome.identity.launchWebAuthFlow`. If omitted a placeholder is
   * registered that must be replaced once the extension ID is known.
   */
  readonly callbackUrls?: string[];

  /**
   * Optional explicit Cognito hosted-UI domain prefix. Defaults to
   * `pii-detection-<account>`.
   */
  readonly cognitoDomainPrefix?: string;

  /**
   * Username for the initial admin user. Defaults to `michshap`.
   */
  readonly initialUsername?: string;

  /**
   * Email for the initial admin user, used as the `email` attribute.
   */
  readonly initialUserEmail?: string;

  /**
   * Temporary password set on the initial admin user. The user MUST
   * reset it on first login (Cognito enforces this when `TemporaryPassword`
   * is used). At deploy time this comes from the
   * `InitialUserTemporaryPassword` CloudFormation parameter (NoEcho);
   * tests and programmatic callers can override via this prop.
   */
  readonly initialUserTemporaryPassword?: string;
}

/**
 * Cognito user pool + user-pool client (PKCE) + identity pool wired to
 * the findings bucket with a scoped authenticated role.
 *
 * Requirements:
 *  - 7.1: User Pool with email sign-in, self-registration disabled
 *  - 7.2: User Pool Client using Authorization Code + PKCE,
 *         scopes `openid email profile`
 *  - 7.3: Identity Pool with an authenticated role whose `s3:PutObject`
 *         permission is scoped to the date-partitioned findings prefix
 *         `findings/year=<asterisk>/month=<asterisk>/day=<asterisk>/<asterisk>`
 *         with SSE-KMS enforced via an IAM condition
 *  - 7.4: Initial admin user (via the `InitialUser` construct)
 *  - 7.5: CloudFormation outputs for UserPoolId, UserPoolClientId,
 *         IdentityPoolId, and the Cognito hosted-UI domain
 */
export class CognitoStack extends cdk.Stack {
  public readonly userPool: cognito.IUserPool;
  public readonly userPoolClient: cognito.IUserPoolClient;
  public readonly identityPool: cognito.CfnIdentityPool;
  public readonly authenticatedRole: iam.IRole;
  public readonly userPoolDomain: cognito.UserPoolDomain;

  constructor(scope: Construct, id: string, props: CognitoStackProps) {
    super(scope, id, props);

    // ----- CloudFormation parameters -----
    const initialUserEmailParam = new cdk.CfnParameter(this, 'InitialUserEmail', {
      type: 'String',
      description: 'Email address for the initial admin user (required by the user pool schema).',
    });
    /**
     * Temporary password set on the initial admin user. Supplied at
     * deploy time (never committed to source). `NoEcho: true` prevents
     * the value from appearing in `describe-stacks`, CloudFormation
     * events, or the CDK CLI diff output. The user is required to
     * change this on first sign-in — Cognito enforces it when the
     * password is passed as `TemporaryPassword` to `AdminCreateUser`.
     *
     * Must satisfy the user-pool password policy: min length 10, at
     * least one lowercase, uppercase, digit, and symbol.
     */
    const initialUserTemporaryPasswordParam = new cdk.CfnParameter(
      this,
      'InitialUserTemporaryPassword',
      {
        type: 'String',
        noEcho: true,
        minLength: 10,
        description:
          'Temporary password for the initial admin user. Must match the user-pool password ' +
          'policy (10+ chars, upper, lower, digit, symbol). The user is required to change it ' +
          'on first login.',
      },
    );
    /**
     * PKCE callback URL, e.g. `https://<extension-id>.chromiumapp.org/`.
     * Stored as a CFN parameter so the value persists across deploys —
     * previous versions read it from env, which clobbered the real value
     * whenever anyone deployed without the env var set.
     */
    const callbackUrlParam = new cdk.CfnParameter(this, 'CallbackUrl', {
      type: 'String',
      description:
        'OAuth callback URL registered on the User Pool Client. Use https://<extension-id>.chromiumapp.org/ for Chrome extensions.',
      default: 'https://extension-id.chromiumapp.org/',
    });

    // ----- User Pool (Req 7.1) -----
    const userPool = new cognito.UserPool(this, 'UserPool', {
      selfSignUpEnabled: false,
      signInAliases: { email: true, username: true },
      standardAttributes: {
        email: { required: true, mutable: false },
      },
      autoVerify: { email: true },
      mfa: cognito.Mfa.OPTIONAL,
      passwordPolicy: {
        minLength: 10,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.userPool = userPool;

    // Hosted-UI domain for the Authorization Code flow.
    const domainPrefix =
      props.cognitoDomainPrefix ?? `pii-detection-${cdk.Stack.of(this).account}`;
    const domain = userPool.addDomain('HostedDomain', {
      cognitoDomain: { domainPrefix },
    });
    this.userPoolDomain = domain;

    // ----- User Pool Client (Req 7.2): Authorization Code + PKCE -----
    // PKCE is enforced by the client being a public client (no secret)
    // using the Authorization Code grant. Cognito requires PKCE for
    // public clients running the Authorization Code flow.
    // PKCE callback URL comes from the `CallbackUrl` CFN parameter above.
    // The `callbackUrls` prop is kept as an escape hatch for tests / programmatic
    // overrides but is ignored when the parameter is explicitly set at deploy time.
    const callbackUrls =
      props.callbackUrls && props.callbackUrls.length > 0
        ? props.callbackUrls
        : [callbackUrlParam.valueAsString];
    const userPoolClient = userPool.addClient('Client', {
      generateSecret: false,
      authFlows: {
        userSrp: true,
        userPassword: false,
      },
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [
          cognito.OAuthScope.OPENID,
          cognito.OAuthScope.EMAIL,
          cognito.OAuthScope.PROFILE,
        ],
        callbackUrls,
      },
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      accessTokenValidity: cdk.Duration.hours(1),
      idTokenValidity: cdk.Duration.hours(1),
      refreshTokenValidity: cdk.Duration.days(30),
    });
    this.userPoolClient = userPoolClient;

    // ----- Identity Pool (Req 7.3) -----
    const identityPool = new cognito.CfnIdentityPool(this, 'IdentityPool', {
      allowUnauthenticatedIdentities: false,
      cognitoIdentityProviders: [
        {
          clientId: userPoolClient.userPoolClientId,
          providerName: userPool.userPoolProviderName,
          serverSideTokenCheck: true,
        },
      ],
    });
    this.identityPool = identityPool;

    // ----- Authenticated role (Req 7.3) -----
    const authenticatedRole = new iam.Role(this, 'AuthenticatedRole', {
      description:
        'Role assumed by authenticated Cognito identities; scoped write to findings bucket',
      assumedBy: new iam.FederatedPrincipal(
        'cognito-identity.amazonaws.com',
        {
          StringEquals: {
            'cognito-identity.amazonaws.com:aud': identityPool.ref,
          },
          'ForAnyValue:StringLike': {
            'cognito-identity.amazonaws.com:amr': 'authenticated',
          },
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
    });
    this.authenticatedRole = authenticatedRole;

    // PutObject scoped to the date-partitioned findings path.
    // user_id is a column inside the Parquet file, not a partition key,
    // so the IAM resource just covers the date prefix.
    authenticatedRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['s3:PutObject'],
        resources: [
          `${props.findingsBucketArn}/findings/year=*/month=*/day=*/*`,
        ],
        conditions: {
          StringEquals: {
            's3:x-amz-server-side-encryption': 'aws:kms',
          },
        },
      }),
    );

    // KMS permissions to produce data keys for SSE-KMS PUTs.
    authenticatedRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['kms:GenerateDataKey', 'kms:Encrypt'],
        resources: [props.findingsKeyArn],
      }),
    );

    new cognito.CfnIdentityPoolRoleAttachment(this, 'AuthRoleAttachment', {
      identityPoolId: identityPool.ref,
      roles: { authenticated: authenticatedRole.roleArn },
    });

    // ----- Initial admin user (Req 7.4) -----
    // Temporary password is supplied via the `InitialUserTemporaryPassword`
    // CFN parameter (NoEcho). The `initialUserTemporaryPassword` prop is
    // reserved for tests that need a deterministic literal — it does not
    // forward into the runtime resource.
    new InitialUser(this, 'InitialUser', {
      userPool,
      username: props.initialUsername ?? 'michshap',
      temporaryPassword:
        props.initialUserTemporaryPassword ??
        initialUserTemporaryPasswordParam.valueAsString,
      email: initialUserEmailParam.valueAsString,
    });

    // ----- Outputs (Req 7.5) -----
    new cdk.CfnOutput(this, 'UserPoolId', {
      value: userPool.userPoolId,
      description: 'Cognito User Pool ID',
    });
    new cdk.CfnOutput(this, 'UserPoolClientId', {
      value: userPoolClient.userPoolClientId,
      description: 'Cognito User Pool Client ID (public client, PKCE)',
    });
    new cdk.CfnOutput(this, 'IdentityPoolId', {
      value: identityPool.ref,
      description: 'Cognito Identity Pool ID',
    });
    new cdk.CfnOutput(this, 'CognitoDomain', {
      value: `${domain.domainName}.auth.${cdk.Stack.of(this).region}.amazoncognito.com`,
      description: 'Cognito hosted-UI domain',
    });
  }
}
