import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export interface ModelHostingStackProps extends cdk.StackProps {
  /** Cognito User Pool used to authorize the /sign-cookies endpoint. */
  readonly userPool: cognito.IUserPool;
}

/**
 * Private-by-default hosting for the browser model.
 *
 * The Chrome extension downloads ~2.7 GB of model files with plain
 * unauthenticated `fetch()` (Transformers.js has no way to sign S3
 * requests). A raw public bucket is off the table. We want:
 *
 *   1. Tamper-proof, encrypted-at-rest storage with no public access.
 *   2. Cross-region edge caching so the first-time download is fast for
 *      users anywhere.
 *   3. Per-user auth tied to Cognito so only signed-in users can load.
 *
 * The architecture:
 *
 *     ┌──────────────────────┐        ┌───────────────────────────────┐
 *     │  Chrome Extension    │        │  API Gateway + Cognito auth   │
 *     │  (service worker)    │ ──1──▶ │  GET /sign-cookies            │
 *     │                      │        │  Lambda signs policy with key │
 *     │                      │ ◀──    │  from Secrets Manager         │
 *     │  chrome.cookies.set  │        └───────────────────────────────┘
 *     └──────────────────────┘
 *                │
 *                │ 2. Transformers.js fetch(CloudFront URL,
 *                │    credentials: 'include')  — cookies go along
 *                ▼
 *     ┌─────────────────────┐  OAC   ┌──────────────────────┐
 *     │  CloudFront         │ ────▶ │  Private S3 bucket   │
 *     │  (TrustedKeyGroups  │        │  (BPA on, SSE-S3)    │
 *     │   enforced)         │        └──────────────────────┘
 *     └─────────────────────┘
 *
 * ## Why signed cookies (not signed URLs)
 *
 * Transformers.js appends paths to `env.remoteHost` without re-signing
 * each sub-resource. Signed cookies set once on the CloudFront domain
 * cover every file under a wildcard `Resource` policy. The extension
 * has the `cookies` permission and adds the CloudFront domain to
 * `host_permissions`, so outgoing `fetch(url, { credentials: 'include' })`
 * carries them automatically.
 *
 * ## Key provisioning
 *
 * The RSA signing keypair is generated at deploy time by a custom
 * resource Lambda. The private key lives in Secrets Manager and is
 * never exposed. CloudFront receives the public half via L2 constructs
 * whose encoded key starts as a placeholder and is overwritten by the
 * keygen Lambda on the first successful deploy.
 *
 * Placeholder bootstrapping lets us model the `TrustedKeyGroups`
 * relationship in CDK at synth time without committing a real key.
 * The placeholder public key can NEVER verify a valid signature; the
 * keygen Lambda replaces it before the distribution serves traffic.
 */
export class ModelHostingStack extends cdk.Stack {
  public readonly hostingBucket: s3.IBucket;
  public readonly distribution: cloudfront.IDistribution;
  public readonly signerApiUrl: string;

  constructor(scope: Construct, id: string, props: ModelHostingStackProps) {
    super(scope, id, props);

    const SECRET_NAME = 'pii/model-signer-private-key';
    // Use distinct resource names from any legacy CFN-managed values so
    // that migrating from the old placeholder-PEM design doesn't collide
    // with still-pending deletes of the legacy resources. The suffix is
    // stable across deploys so the Custom Resource's name-based lookup
    // remains idempotent on subsequent runs.
    const PUBLIC_KEY_NAME = `pii-model-signer-cr-${this.stackName}`;
    const KEY_GROUP_NAME = `pii-model-signer-cr-group-${this.stackName}`;
    const MODEL_PREFIX = 'browser-model';

    // -----------------------------------------------------------------
    // 1. Access-log buckets. Separate buckets for S3 and CloudFront.
    // -----------------------------------------------------------------
    const s3AccessLogBucket = new s3.Bucket(this, 'S3AccessLogBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      autoDeleteObjects: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_PREFERRED,
    });

    const cfAccessLogBucket = new s3.Bucket(this, 'CloudFrontAccessLogBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      autoDeleteObjects: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      // CloudFront log delivery writes with ACLs, so the bucket needs
      // object-ACLs enabled (contrary to the rest of our buckets).
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_PREFERRED,
    });

    // -----------------------------------------------------------------
    // 2. Private S3 bucket for the model files.
    //
    // SSE-S3, not SSE-KMS: CloudFront's OAC GETs would otherwise need
    // a KMS grant per-distribution, which we skip for simplicity. The
    // model weights are derived from an Apache-2.0 base model; SSE-S3
    // is appropriate.
    // -----------------------------------------------------------------
    const hostingBucket = new s3.Bucket(this, 'HostingBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      versioned: true,
      enforceSSL: true,
      autoDeleteObjects: true,
      serverAccessLogsBucket: s3AccessLogBucket,
      serverAccessLogsPrefix: 'hosting-access/',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.hostingBucket = hostingBucket;

    // -----------------------------------------------------------------
    // 3. Signing keypair bootstrap.
    //
    // The CloudFront `PublicKey` resource's `EncodedKey` is immutable —
    // AWS explicitly rejects `UpdatePublicKey` attempts with:
    //     CannotChangeImmutablePublicKeyFields: "You cannot modify
    //     encoded material and name of a public key once created."
    //
    // That means the old placeholder-then-overwrite dance cannot work;
    // any template that sets `EncodedKey` to a literal gets stuck with
    // that literal forever. So instead of a CloudFormation-managed
    // `AWS::CloudFront::PublicKey`, we manage the whole signing
    // identity (private key + public key + key group) via a single
    // bootstrap Lambda invoked at stack CREATE:
    //
    //   1. Generate a fresh RSA-2048 keypair in the Lambda.
    //   2. Put the private PEM into Secrets Manager.
    //   3. Call CloudFront CreatePublicKey with the public PEM.
    //   4. Call CloudFront CreateKeyGroup referencing the public key.
    //   5. Return the publicKeyId, keyGroupId, and secretArn as
    //      CustomResource data fields for downstream references.
    //
    // On stack UPDATE the Lambda is idempotent: it reuses whatever is
    // already stored in Secrets Manager and only re-creates CloudFront
    // resources if they don't exist. On stack DELETE it retains all
    // three resources so any still-valid signed cookies keep working.
    // Operators rotate by bumping the `modelSignerKeyVersion` context
    // parameter, which changes the CR's physical id and forces a full
    // regenerate.
    // -----------------------------------------------------------------
    const keyVersion = this.node.tryGetContext('modelSignerKeyVersion') ?? 'v1';

    const keyBootstrapFn = new lambda.Function(this, 'SignerBootstrapFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.minutes(2),
      memorySize: 256,
      environment: {
        SECRET_NAME,
        PUBLIC_KEY_NAME,
        KEY_GROUP_NAME,
      },
      code: lambda.Code.fromInline(`
const { generateKeyPairSync, createPublicKey, randomUUID } = require('crypto');
const https = require('https');
const { URL } = require('url');
const {
  SecretsManagerClient, CreateSecretCommand, UpdateSecretCommand,
  GetSecretValueCommand,
} = require('@aws-sdk/client-secrets-manager');
const {
  CloudFrontClient, ListPublicKeysCommand,
  CreatePublicKeyCommand, ListKeyGroupsCommand,
  CreateKeyGroupCommand,
} = require('@aws-sdk/client-cloudfront');

const sm = new SecretsManagerClient({});
const cf = new CloudFrontClient({});

// Minimal CloudFormation custom-resource response helper.
// CFN sends a signed pre-signed URL in event.ResponseURL; we PUT JSON to it.
function respond(event, status, data, physicalResourceId, reason) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      Status: status,
      Reason: reason || (status === 'FAILED' ? 'See CloudWatch logs' : 'OK'),
      PhysicalResourceId: physicalResourceId || event.LogicalResourceId,
      StackId: event.StackId,
      RequestId: event.RequestId,
      LogicalResourceId: event.LogicalResourceId,
      NoEcho: false,
      Data: data || {},
    });
    const u = new URL(event.ResponseURL);
    const req = https.request({
      hostname: u.hostname,
      port: 443,
      path: u.pathname + u.search,
      method: 'PUT',
      headers: { 'Content-Type': '', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => { res.on('data', () => {}); res.on('end', resolve); });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function getOrCreatePrivatePem(secretName) {
  try {
    const got = await sm.send(new GetSecretValueCommand({ SecretId: secretName }));
    if (got.SecretString && got.SecretString.includes('BEGIN PRIVATE KEY')) {
      console.log('reusing existing private key from Secrets Manager');
      return got.SecretString;
    }
  } catch (e) {
    if (e.name !== 'ResourceNotFoundException') throw e;
  }

  const kp = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding:  { type: 'spki',  format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const privatePem = kp.privateKey;

  try {
    await sm.send(new CreateSecretCommand({
      Name: secretName,
      SecretString: privatePem,
      Description: 'CloudFront signing private key (RSA-2048, PEM)',
    }));
    console.log('created Secrets Manager entry with fresh private key');
  } catch (e) {
    if (e.name !== 'ResourceExistsException') throw e;
    await sm.send(new UpdateSecretCommand({
      SecretId: secretName, SecretString: privatePem,
    }));
    console.log('updated Secrets Manager entry with fresh private key');
  }
  return privatePem;
}

async function findPublicKeyByName(name) {
  let marker;
  do {
    const page = await cf.send(new ListPublicKeysCommand({ Marker: marker, MaxItems: '100' }));
    const found = (page.PublicKeyList?.Items || []).find(x => x.Name === name);
    if (found) return found.Id;
    marker = page.PublicKeyList?.NextMarker;
  } while (marker);
  return undefined;
}

async function findKeyGroupByName(name) {
  let marker;
  do {
    const page = await cf.send(new ListKeyGroupsCommand({ Marker: marker, MaxItems: '100' }));
    const found = (page.KeyGroupList?.Items || []).find(x => x.KeyGroup?.KeyGroupConfig?.Name === name);
    if (found) return found.KeyGroup.Id;
    marker = page.KeyGroupList?.NextMarker;
  } while (marker);
  return undefined;
}

async function getOrCreatePublicKey(name, privatePem) {
  const existingId = await findPublicKeyByName(name);
  if (existingId) {
    console.log('reusing existing CloudFront public key:', existingId);
    return existingId;
  }
  const publicPem = createPublicKey(privatePem).export({ type: 'spki', format: 'pem' });
  const res = await cf.send(new CreatePublicKeyCommand({
    PublicKeyConfig: {
      CallerReference: 'pii-model-signer-' + randomUUID(),
      Name: name,
      EncodedKey: publicPem,
      Comment: 'Extension signing public key',
    },
  }));
  console.log('created CloudFront public key:', res.PublicKey?.Id);
  return res.PublicKey.Id;
}

async function getOrCreateKeyGroup(name, publicKeyId) {
  const existingId = await findKeyGroupByName(name);
  if (existingId) {
    console.log('reusing existing CloudFront key group:', existingId);
    return existingId;
  }
  const res = await cf.send(new CreateKeyGroupCommand({
    KeyGroupConfig: {
      Name: name,
      Items: [publicKeyId],
      Comment: 'Trusted key group for extension model access',
    },
  }));
  console.log('created CloudFront key group:', res.KeyGroup?.Id);
  return res.KeyGroup.Id;
}

exports.handler = async (event) => {
  console.log('Event:', JSON.stringify(event));
  const pid = event.PhysicalResourceId || 'signer-bootstrap';
  try {
    if (event.RequestType === 'Delete') {
      // Retain everything so outstanding signed cookies stay valid.
      console.log('Delete requested; retaining key material.');
      return respond(event, 'SUCCESS', {}, pid);
    }

    // Prefer names from resource Properties (each deploy can change them)
    // and fall back to env vars for backwards compatibility.
    const props = event.ResourceProperties || {};
    const secretName = props.SecretName || process.env.SECRET_NAME;
    const publicKeyName = props.PublicKeyName || process.env.PUBLIC_KEY_NAME;
    const keyGroupName = props.KeyGroupName || process.env.KEY_GROUP_NAME;

    const privatePem = await getOrCreatePrivatePem(secretName);
    const publicKeyId = await getOrCreatePublicKey(publicKeyName, privatePem);
    const keyGroupId = await getOrCreateKeyGroup(keyGroupName, publicKeyId);

    return respond(event, 'SUCCESS', {
      PublicKeyId: publicKeyId,
      KeyGroupId: keyGroupId,
      SecretName: secretName,
    }, pid);
  } catch (err) {
    console.error('bootstrap failed:', err);
    return respond(event, 'FAILED', {}, pid, err && err.message ? err.message : String(err));
  }
};
      `),
    });

    keyBootstrapFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'secretsmanager:CreateSecret',
          'secretsmanager:UpdateSecret',
          'secretsmanager:DescribeSecret',
          'secretsmanager:GetSecretValue',
          'secretsmanager:TagResource',
        ],
        resources: [
          `arn:aws:secretsmanager:${this.region}:${this.account}:secret:${SECRET_NAME}-*`,
        ],
      }),
    );
    keyBootstrapFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'cloudfront:ListPublicKeys',
          'cloudfront:GetPublicKey',
          'cloudfront:CreatePublicKey',
          'cloudfront:ListKeyGroups',
          'cloudfront:GetKeyGroup',
          'cloudfront:CreateKeyGroup',
        ],
        // CloudFront public keys / key groups don't support resource-level ARNs.
        resources: ['*'],
      }),
    );

    // Wire the Lambda as a CloudFormation custom resource so `Fn::GetAtt`
    // resolves the Data fields directly. The public-key / key-group
    // names are baked into the resource properties so CFN re-invokes the
    // Lambda on any name change (e.g. when migrating away from legacy
    // CFN-managed resources).
    const keyBootstrap = new cdk.CustomResource(this, 'SignerBootstrap', {
      serviceToken: keyBootstrapFn.functionArn,
      resourceType: 'Custom::PiiModelSignerBootstrap',
      properties: {
        KeyVersion: keyVersion,
        PublicKeyName: PUBLIC_KEY_NAME,
        KeyGroupName: KEY_GROUP_NAME,
        SecretName: SECRET_NAME,
      },
    });

    const publicKeyId = keyBootstrap.getAttString('PublicKeyId');
    const keyGroupId  = keyBootstrap.getAttString('KeyGroupId');

    // Import the key group by id so the L2 Distribution can set it in
    // TrustedKeyGroups without CloudFormation managing the group itself.
    const keyGroup = cloudfront.KeyGroup.fromKeyGroupId(this, 'SignerKeyGroupImported', keyGroupId);

    // -----------------------------------------------------------------
    // 4. CloudFront distribution.
    //
    // OAC gives CloudFront read access to the private bucket. Every
    // request must carry signed cookies or it gets a 403. Response
    // headers allow cross-origin reads from extension contexts.
    // -----------------------------------------------------------------
    const oac = new cloudfront.S3OriginAccessControl(this, 'ModelOAC', {
      originAccessControlName: `pii-model-oac-${this.stackName}`,
      description: 'OAC for the PII model bucket',
    });

    // CloudFront Function that echoes the request's Origin header into
    // the Access-Control-Allow-Origin response header. Needed because
    // credentialed cross-origin CORS (signed cookies mode) forbids '*'
    // for Allow-Origin, and we can't enumerate every extension ID at
    // CDK synth time. The ResponseHeadersPolicy above places a sentinel
    // origin; this function replaces it at the edge per-request.
    const corsEchoFn = new cloudfront.Function(this, 'CorsEchoFn', {
      functionName: `pii-model-cors-echo-${this.stackName}`,
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(`
function handler(event) {
  var response = event.response;
  var request = event.request;
  var origin = request.headers.origin && request.headers.origin.value;
  if (origin) {
    response.headers['access-control-allow-origin'] = { value: origin };
    response.headers['access-control-allow-credentials'] = { value: 'true' };
    response.headers['vary'] = { value: 'Origin' };
  }
  return response;
}
      `),
    });

    const responseHeadersPolicy = new cloudfront.ResponseHeadersPolicy(
      this, 'ModelResponseHeaders',
      {
        responseHeadersPolicyName: `pii-model-cors-${this.stackName}`,
        corsBehavior: {
          accessControlAllowCredentials: true,
          // CORS spec: cannot use '*' for headers/origins when credentials
          // are allowed. List the headers Transformers.js fetches carry.
          accessControlAllowHeaders: [
            'Content-Type', 'Authorization', 'Range', 'Cache-Control',
          ],
          accessControlAllowMethods: ['GET', 'HEAD', 'OPTIONS'],
          // Same constraint for origins — cannot be '*' with credentials.
          // We mirror the caller's Origin header via `originOverride: false`
          // for the CORS fields (below). CloudFront returns the specific
          // Origin the request carried, which is what Chrome extensions
          // require.
          accessControlAllowOrigins: [
            // Chrome extensions generate origins like
            // `chrome-extension://<id>`; we can't enumerate extension IDs
            // ahead of time. Instead we return the echoed Origin below via
            // a CloudFront Function. For the baseline config we list a
            // sentinel that would never match; the function overrides.
            'https://example.invalid',
          ],
          accessControlExposeHeaders: [
            'ETag', 'Content-Length', 'Content-Type',
          ],
          accessControlMaxAge: cdk.Duration.hours(1),
          originOverride: true,
        },
        securityHeadersBehavior: {
          strictTransportSecurity: {
            accessControlMaxAge: cdk.Duration.days(365),
            includeSubdomains: true,
            override: true,
          },
          contentTypeOptions: { override: true },
        },
      },
    );

    const distribution = new cloudfront.Distribution(this, 'ModelDistribution', {
      comment: 'PII fine-tuned model edge cache',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(hostingBucket, {
          originAccessControl: oac,
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy,
        trustedKeyGroups: [keyGroup],
        compress: true,
        functionAssociations: [
          {
            function: corsEchoFn,
            eventType: cloudfront.FunctionEventType.VIEWER_RESPONSE,
          },
        ],
      },
      enableLogging: true,
      logBucket: cfAccessLogBucket,
      logFilePrefix: 'cf-access/',
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
    });
    this.distribution = distribution;

    // -----------------------------------------------------------------
    // 5. Signer Lambda — mints CloudFront signed cookies for callers
    //    who present a valid Cognito ID token.
    // -----------------------------------------------------------------
    const signerFn = new lambda.Function(this, 'SignerFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: {
        SECRET_NAME,
        PUBLIC_KEY_ID: publicKeyId,
        DISTRIBUTION_DOMAIN: distribution.distributionDomainName,
        MODEL_PREFIX,
      },
      code: lambda.Code.fromInline(`
const crypto = require('crypto');
const {
  SecretsManagerClient, GetSecretValueCommand,
} = require('@aws-sdk/client-secrets-manager');

const sm = new SecretsManagerClient({});
let cachedPem;

async function getPrivatePem() {
  if (!cachedPem) {
    const res = await sm.send(new GetSecretValueCommand({
      SecretId: process.env.SECRET_NAME,
    }));
    cachedPem = res.SecretString;
  }
  return cachedPem;
}

function base64urlFromStd(b64) {
  // CloudFront's custom base64 alphabet per
  // https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-linux-openssl.html
  //   '+' -> '-'
  //   '/' -> '~'
  //   '=' -> '_'
  return b64.replace(/\\+/g, '-').replace(/\\//g, '~').replace(/=/g, '_');
}

exports.handler = async (event) => {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers, body: '' };
  }

  try {
    const ttlSeconds = Math.min(
      Math.max(Number(event.queryStringParameters?.ttlSeconds || 3600), 60),
      24 * 3600,
    );

    const distDomain = process.env.DISTRIBUTION_DOMAIN;
    const resource = \`https://\${distDomain}/\${process.env.MODEL_PREFIX}/*\`;
    const expires = Math.floor(Date.now() / 1000) + ttlSeconds;

    const policy = {
      Statement: [
        {
          Resource: resource,
          Condition: { DateLessThan: { 'AWS:EpochTime': expires } },
        },
      ],
    };
    const policyJson = JSON.stringify(policy);
    const policyB64 = base64urlFromStd(Buffer.from(policyJson).toString('base64'));

    const privatePem = await getPrivatePem();
    const signer = crypto.createSign('RSA-SHA1');
    signer.update(policyJson);
    signer.end();
    const signatureB64 = base64urlFromStd(signer.sign(privatePem).toString('base64'));

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        domain: distDomain,
        expires,
        resource,
        cookies: {
          'CloudFront-Policy': policyB64,
          'CloudFront-Signature': signatureB64,
          'CloudFront-Key-Pair-Id': process.env.PUBLIC_KEY_ID,
        },
      }),
    };
  } catch (err) {
    console.error('sign-cookies error:', err);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: err.message || String(err) }),
    };
  }
};
      `),
    });

    signerFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [
          `arn:aws:secretsmanager:${this.region}:${this.account}:secret:${SECRET_NAME}-*`,
        ],
      }),
    );
    // Ensure the signing keypair exists before the signer Lambda runs.
    signerFn.node.addDependency(keyBootstrap);

    // -----------------------------------------------------------------
    // 7. API Gateway in front of the signer.
    // -----------------------------------------------------------------
    // API Gateway access log group — required by AwsSolutions-APIG1.
    const apiAccessLog = new logs.LogGroup(this, 'ModelSignerApiAccessLog', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const api = new apigateway.RestApi(this, 'ModelSignerApi', {
      restApiName: 'pii-model-signer',
      description: 'Signs CloudFront cookies for the PII extension',
      deployOptions: {
        stageName: 'prod',
        throttlingRateLimit: 50,
        throttlingBurstLimit: 25,
        // Access + execution logging keeps cdk-nag (APIG1, APIG6) happy
        // and gives operators an audit trail.
        accessLogDestination: new apigateway.LogGroupLogDestination(apiAccessLog),
        accessLogFormat: apigateway.AccessLogFormat.jsonWithStandardFields({
          caller: true, httpMethod: true, ip: true, protocol: true,
          requestTime: true, resourcePath: true, responseLength: true,
          status: true, user: true,
        }),
        loggingLevel: apigateway.MethodLoggingLevel.INFO,
        dataTraceEnabled: false,
        metricsEnabled: true,
      },
      defaultCorsPreflightOptions: {
        allowOrigins: apigateway.Cors.ALL_ORIGINS,
        allowMethods: ['GET', 'OPTIONS'],
        allowHeaders: ['Content-Type', 'Authorization'],
        allowCredentials: false,
      },
      cloudWatchRole: true,
    });

    const authorizer = new apigateway.CognitoUserPoolsAuthorizer(
      this, 'SignerAuthorizer',
      {
        cognitoUserPools: [props.userPool],
        authorizerName: 'SignerAuthorizer',
      },
    );

    const signCookies = api.root.addResource('sign-cookies');
    signCookies.addMethod('GET', new apigateway.LambdaIntegration(signerFn), {
      authorizer,
      authorizationType: apigateway.AuthorizationType.COGNITO,
    });

    this.signerApiUrl = api.url;

    // -----------------------------------------------------------------
    // 8. Outputs
    // -----------------------------------------------------------------
    new cdk.CfnOutput(this, 'ModelHostingBucketName', {
      value: hostingBucket.bucketName,
      description: 'Upload model files here (see notebook cell 39)',
    });
    new cdk.CfnOutput(this, 'ModelCloudFrontDomain', {
      value: distribution.distributionDomainName,
      description: 'CloudFront domain — extension env.remoteHost is https://<this>/',
    });
    new cdk.CfnOutput(this, 'ModelSignerApiUrl', {
      value: api.url,
      description: 'GET {url}sign-cookies with a Cognito ID token',
    });
    new cdk.CfnOutput(this, 'ModelSignerSecretName', {
      value: SECRET_NAME,
      description: 'Secrets Manager secret holding the signing private key',
    });
  }
}
