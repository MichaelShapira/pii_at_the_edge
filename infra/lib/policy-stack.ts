import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as cr from 'aws-cdk-lib/custom-resources';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { Construct } from 'constructs';

export interface PolicyStackProps extends cdk.StackProps {
  /** Cognito User Pool used to authorize the /policy endpoint. */
  readonly userPool: cognito.IUserPool;
}

/**
 * Enterprise scan-policy infrastructure.
 *
 * Provisions:
 *   - DynamoDB table `pii-scan-policies` keyed by `urlPattern`
 *   - Lambda function that reads the table and returns matching policies
 *   - API Gateway REST API with Cognito authorizer on GET /policy
 *   - Seed data: WhatsApp accumulate policy + default navigation policy
 *
 * The extension polls GET /policy?url=<current-tab-url> on startup and
 * every 15 minutes. The Lambda returns the most-specific matching policy
 * (longest urlPattern prefix match).
 *
 * Policy item shape:
 *   urlPattern   (PK, String)  — glob-style prefix, e.g. "web.whatsapp.com"
 *   trigger      (String)      — "navigation" | "form_submit" | "accumulate"
 *   enabled      (Boolean)     — org-level on/off switch
 *   accumulateWindowMinutes (Number, optional) — for "accumulate" trigger
 *   accumulateMaxChars      (Number, optional) — flush buffer at this size
 *   categories   (List<String>, optional) — override default PII categories
 *   operatingPoint (String, optional)     — override default operating point
 *   description  (String, optional)       — human-readable policy note
 */
export class PolicyStack extends cdk.Stack {
  public readonly policyTable: dynamodb.Table;
  public readonly policyApiUrl: string;

  constructor(scope: Construct, id: string, props: PolicyStackProps) {
    super(scope, id, props);

    // ----- DynamoDB table -----
    this.policyTable = new dynamodb.Table(this, 'ScanPolicies', {
      tableName: 'pii-scan-policies',
      partitionKey: { name: 'urlPattern', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecovery: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
    });

    // ----- Lambda: policy resolver -----
    const policyFn = new lambda.Function(this, 'PolicyFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: {
        TABLE_NAME: this.policyTable.tableName,
      },
      code: lambda.Code.fromInline(`
const { DynamoDBClient, ScanCommand } = require('@aws-sdk/client-dynamodb');
const { unmarshall } = require('@aws-sdk/util-dynamodb');
const client = new DynamoDBClient({});

exports.handler = async (event) => {
  const url = event.queryStringParameters?.url ?? '';
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  };

  try {
    // Fetch all enabled policies (table is small — org-level, not per-user).
    const result = await client.send(new ScanCommand({
      TableName: process.env.TABLE_NAME,
      FilterExpression: '#en = :t',
      ExpressionAttributeNames: { '#en': 'enabled' },
      ExpressionAttributeValues: { ':t': { BOOL: true } },
    }));

    const policies = (result.Items ?? []).map(unmarshall);

    // Special case: return ALL policies for the options page list view.
    if (url === '__list_all__') {
      // Also fetch disabled policies for the full list.
      const allResult = await client.send(new ScanCommand({
        TableName: process.env.TABLE_NAME,
      }));
      const allPolicies = (allResult.Items ?? []).map(unmarshall);
      allPolicies.sort((a, b) => (a.urlPattern ?? '').localeCompare(b.urlPattern ?? ''));
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify(allPolicies),
      };
    }

    // Find the most specific matching policy. We parse the URL's host
    // and match the urlPattern as a host suffix — NOT a substring — so
    // a pattern like "com" cannot match every .com site by accident.
    let best = null;
    let bestLen = -1;
    let host = '';
    try {
      host = new URL(url).host.toLowerCase();
    } catch (e) {
      host = '';
    }
    for (const policy of policies) {
      const pattern = (policy.urlPattern ?? '').toLowerCase();
      if (!pattern) continue;
      // Strip leading "*." wildcard — "*.salesforce.com" should match
      // "na1.salesforce.com" and "salesforce.com".
      const stripped = pattern.startsWith('*.') ? pattern.slice(2) : pattern;
      // Match only if the URL's HOST equals stripped or ends with "." + stripped.
      const hostMatches =
        host === stripped || host.endsWith('.' + stripped);
      if (hostMatches && stripped.length > bestLen) {
        best = policy;
        bestLen = stripped.length;
      }
    }

    // Return matched policy or a safe default (no background scanning).
    const response = best ?? {
      urlPattern: '*',
      trigger: 'manual',
      enabled: true,
      description: 'Default: manual scan only',
    };

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify(response),
    };
  } catch (err) {
    console.error('policy-fn error:', err);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: 'internal error' }),
    };
  }
};
      `),
    });

    this.policyTable.grantReadData(policyFn);

    // ----- API Gateway CloudWatch role (account-level, required for logging) -----
    const apigwCloudWatchRole = new iam.Role(this, 'ApiGwCloudWatchRole', {
      assumedBy: new iam.ServicePrincipal('apigateway.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AmazonAPIGatewayPushToCloudWatchLogs',
        ),
      ],
    });
    new apigateway.CfnAccount(this, 'ApiGwAccount', {
      cloudWatchRoleArn: apigwCloudWatchRole.roleArn,
    });

    const accessLogGroup = new logs.LogGroup(this, 'PolicyApiAccessLogs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ----- API Gateway with Cognito authorizer -----
    const api = new apigateway.RestApi(this, 'PolicyApi', {
      restApiName: 'pii-policy-api',
      description: 'Scan policy endpoint for PII Detection extension',
      defaultCorsPreflightOptions: {
        allowOrigins: apigateway.Cors.ALL_ORIGINS,
        allowMethods: ['GET', 'OPTIONS'],
        allowHeaders: ['Authorization', 'Content-Type'],
      },
      deployOptions: {
        stageName: 'prod',
        throttlingRateLimit: 100,
        throttlingBurstLimit: 50,
        loggingLevel: apigateway.MethodLoggingLevel.ERROR,
        metricsEnabled: true,
        accessLogDestination: new apigateway.LogGroupLogDestination(accessLogGroup),
        accessLogFormat: apigateway.AccessLogFormat.jsonWithStandardFields(),
      },
    });

    const authorizer = new apigateway.CognitoUserPoolsAuthorizer(
      this,
      'PolicyAuthorizer',
      {
        cognitoUserPools: [props.userPool],
        authorizerName: 'CognitoAuthorizer',
        identitySource: 'method.request.header.Authorization',
      },
    );

    const policyResource = api.root.addResource('policy');
    policyResource.addMethod(
      'GET',
      new apigateway.LambdaIntegration(policyFn),
      {
        authorizer,
        authorizationType: apigateway.AuthorizationType.COGNITO,
        requestParameters: {
          'method.request.querystring.url': false,
        },
      },
    );

    this.policyApiUrl = api.url;

    // ----- Seed policies via AwsCustomResource -----
    const seedPolicies = [
      // WhatsApp: accumulate messages over 5 minutes before scanning.
      {
        urlPattern: { S: 'web.whatsapp.com' },
        trigger: { S: 'accumulate' },
        enabled: { BOOL: true },
        accumulateWindowMinutes: { N: '5' },
        accumulateMaxChars: { N: '10000' },
        description: { S: 'WhatsApp Web: accumulate chat messages, scan every 5 min or 10k chars' },
      },
      // Slack: same accumulate strategy.
      {
        urlPattern: { S: 'app.slack.com' },
        trigger: { S: 'accumulate' },
        enabled: { BOOL: true },
        accumulateWindowMinutes: { N: '5' },
        accumulateMaxChars: { N: '10000' },
        description: { S: 'Slack: accumulate messages, scan every 5 min or 10k chars' },
      },
      // Salesforce: scan on navigation (page already contains customer data).
      {
        urlPattern: { S: '*.salesforce.com' },
        trigger: { S: 'navigation' },
        enabled: { BOOL: true },
        description: { S: 'Salesforce: scan on page load (CRM data already rendered)' },
      },
      // Gmail: scan on navigation.
      {
        urlPattern: { S: 'mail.google.com' },
        trigger: { S: 'navigation' },
        enabled: { BOOL: true },
        description: { S: 'Gmail: scan on page load (emails already rendered)' },
      },
    ];

    for (const item of seedPolicies) {
      new cr.AwsCustomResource(this, `Seed-${item.urlPattern.S.replace(/[^a-zA-Z0-9]/g, '-')}`, {
        resourceType: 'Custom::SeedPolicy',
        onCreate: {
          service: 'DynamoDB',
          action: 'putItem',
          parameters: {
            TableName: this.policyTable.tableName,
            Item: item,
            ConditionExpression: 'attribute_not_exists(urlPattern)',
          },
          physicalResourceId: cr.PhysicalResourceId.of(
            `seed-${item.urlPattern.S}`,
          ),
          ignoreErrorCodesMatching: 'ConditionalCheckFailedException',
        },
        policy: cr.AwsCustomResourcePolicy.fromStatements([
          new iam.PolicyStatement({
            actions: ['dynamodb:PutItem'],
            resources: [this.policyTable.tableArn],
          }),
        ]),
      });
    }

    // -----------------------------------------------------------------
    // Demo page (/demo and /demo-link)
    // -----------------------------------------------------------------
    //
    // A standalone HTML page that exercises every scan trigger the
    // extension supports (icon click, enter key, context menu, keyboard
    // shortcut, form submit, accumulate chat). The page is served by a
    // Lambda mounted on this same API Gateway so we reuse the existing
    // Cognito authorizer and CORS setup.
    //
    // Auth flow:
    //   1. Caller (extension or a browser with a valid ID token) calls
    //      GET /demo-link with `Authorization: <id-token>`. The Cognito
    //      authorizer enforces sign-in.
    //   2. The Lambda returns `{ url, expiresAt }` — a short-lived
    //      HMAC-signed URL to /demo.
    //   3. Caller opens the URL in a new tab. API Gateway has no auth on
    //      /demo, but the Lambda validates the HMAC and TTL before
    //      serving HTML.
    //
    // This two-step dance exists because browsers cannot attach
    // `Authorization` to a plain tab navigation; signed URLs are the
    // standard workaround.

    // Signing secret for /demo URLs. Rotating it invalidates any
    // outstanding link — fine, they're short-lived by design.
    const demoSigningSecret = new secretsmanager.Secret(this, 'DemoSigningSecret', {
      description: 'HMAC-SHA256 signing secret for /demo short-lived URLs',
      generateSecretString: {
        excludePunctuation: true,
        passwordLength: 48,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const demoFn = new lambda.Function(this, 'DemoFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      code: lambda.Code.fromAsset(path.join(__dirname, 'demo-fn')),
      environment: {
        // Secret value is resolved at Lambda invocation via env substitution
        // at deploy time. CDK wires this up through secretValueFromJson-free
        // path by pulling the plaintext into the env block. For a demo page
        // that's acceptable; rotate the secret if you want to invalidate
        // existing links.
        DEMO_SIGNING_SECRET: demoSigningSecret.secretValue.unsafeUnwrap(),
        // API_BASE is derived at runtime from the invocation's
        // `event.requestContext.domainName` + stage — putting it in the
        // env block creates a circular dependency (Lambda → Stage →
        // Method → Lambda).
      },
    });

    const demoResource = api.root.addResource('demo');
    demoResource.addMethod('GET', new apigateway.LambdaIntegration(demoFn), {
      // Public GET — the Lambda validates the signed token itself. Anyone
      // with the signed URL can load the HTML; without it they get a 401.
      authorizationType: apigateway.AuthorizationType.NONE,
    });

    const demoLinkResource = api.root.addResource('demo-link');
    demoLinkResource.addMethod('GET', new apigateway.LambdaIntegration(demoFn), {
      // Cognito-authorized. The caller proves sign-in once to mint a
      // signed URL; the URL itself can then travel as a plain tab
      // navigation (no Authorization header required).
      authorizer,
      authorizationType: apigateway.AuthorizationType.COGNITO,
    });

    // -----------------------------------------------------------------
    // Seed the demo page with BOTH "manual" (so context-menu clicks
    // work when a user right-clicks on the page) AND "accumulate" (so
    // chat-buffer auto-scans fire once `backgroundScan` is opted-in).
    // The toolbar icon click bypasses the policy entirely, so we do
    // NOT need to list "navigation" or any other auto-trigger here
    // unless we want them.
    const demoPolicyPattern = `${api.restApiId}.execute-api.${cdk.Stack.of(this).region}.amazonaws.com`;
    new cr.AwsCustomResource(this, 'Seed-DemoPage', {
      resourceType: 'Custom::SeedPolicy',
      onCreate: {
        service: 'DynamoDB',
        action: 'putItem',
        parameters: {
          TableName: this.policyTable.tableName,
          Item: {
            urlPattern: { S: demoPolicyPattern },
            // List-typed trigger: one URL → multiple allowed kinds.
            trigger: {
              L: [{ S: 'manual' }, { S: 'accumulate' }],
            },
            enabled: { BOOL: true },
            accumulateWindowMinutes: { N: '1' },
            accumulateMaxChars: { N: '2000' },
            description: {
              S:
                'PII Detection demo page — manual (context menu / shortcut) ' +
                '+ accumulate (chat buffer)',
            },
          },
          ConditionExpression: 'attribute_not_exists(urlPattern)',
        },
        physicalResourceId: cr.PhysicalResourceId.of('seed-demo-page-v2'),
        ignoreErrorCodesMatching: 'ConditionalCheckFailedException',
      },
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: ['dynamodb:PutItem'],
          resources: [this.policyTable.tableArn],
        }),
      ]),
    });

    // -----------------------------------------------------------------
    // Outputs
    // -----------------------------------------------------------------

    new cdk.CfnOutput(this, 'DemoLinkUrl', {
      value: `${api.url}demo-link`,
      description:
        'Call GET on this URL with a Cognito ID token to mint a short-lived demo-page link',
    });
    new cdk.CfnOutput(this, 'DemoPageSeedPattern', {
      value: demoPolicyPattern,
      description: 'URL pattern seeded into pii-scan-policies for the demo page',
    });

    new cdk.CfnOutput(this, 'PolicyApiUrl', {
      value: api.url,
      description: 'Scan policy API URL — set as POLICY_API_URL in service-worker.ts',
    });
    new cdk.CfnOutput(this, 'PolicyTableName', {
      value: this.policyTable.tableName,
      description: 'DynamoDB table for scan policies',
    });
  }
}
