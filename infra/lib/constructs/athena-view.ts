import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as cr from 'aws-cdk-lib/custom-resources';

export interface AthenaViewProps {
  /**
   * Athena workgroup the view is registered in.
   */
  readonly workgroupName: string;

  /**
   * Glue database the view lives in.
   */
  readonly databaseName: string;

  /**
   * View name (without database qualifier).
   */
  readonly viewName: string;

  /**
   * The `SELECT` SQL that defines the view. The construct wraps it with
   * `CREATE OR REPLACE VIEW <db>.<name> AS <selectSql>` at deploy time.
   *
   * Use the raw `CREATE OR REPLACE VIEW` statement from the design
   * document verbatim; the construct strips the leading
   * `CREATE OR REPLACE VIEW <db>.<name> AS` if present, so either form
   * works.
   */
  readonly selectSql: string;
}

/**
 * Registers an Athena view inside a Glue database by executing
 * `CREATE OR REPLACE VIEW` via Athena's `StartQueryExecution` API. Runs
 * on every CREATE and UPDATE lifecycle event so the view definition
 * stays in sync with the CDK source.
 *
 * Used by `AnalyticsStack` to provision the ten views backing
 * requirements 10.x (auditor/SecOps) and 11.x (executive).
 *
 * The IAM policy grants broad `*` resources on Athena/Glue/S3 because
 * the CDK `AwsCustomResource` framework does not let us reference the
 * workgroup ARN at the time the policy is built; in production this is
 * further scoped by the workgroup's `enforceWorkGroupConfiguration`
 * setting and the findings bucket's own bucket policy.
 */
export class AthenaView extends Construct {
  public readonly viewName: string;

  constructor(scope: Construct, id: string, props: AthenaViewProps) {
    super(scope, id);

    this.viewName = props.viewName;

    // Build the DDL. If the caller already supplied a full
    // `CREATE OR REPLACE VIEW <db>.<name> AS ...` statement, use it as
    // is; otherwise wrap the SELECT.
    const trimmed = props.selectSql.trim();
    const isFullDdl = /^create\s+or\s+replace\s+view/i.test(trimmed);
    const ddl = isFullDdl
      ? trimmed
      : `CREATE OR REPLACE VIEW ${props.databaseName}.${props.viewName} AS ${trimmed}`;

    const startQuery: cr.AwsSdkCall = {
      service: 'Athena',
      action: 'startQueryExecution',
      parameters: {
        QueryString: ddl,
        WorkGroup: props.workgroupName,
        QueryExecutionContext: { Database: props.databaseName },
      },
      physicalResourceId: cr.PhysicalResourceId.of(
        `${props.databaseName}.${props.viewName}`,
      ),
    };

    new cr.AwsCustomResource(this, 'CreateOrReplaceView', {
      resourceType: 'Custom::AthenaView',
      onCreate: startQuery,
      onUpdate: startQuery,
      // No onDelete: dropping the view on stack delete isn't required
      // (the database is also deleted), and trying to DROP VIEW under a
      // teardown introduces ordering issues with the workgroup.
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            'athena:StartQueryExecution',
            'athena:GetQueryExecution',
            'athena:GetQueryResults',
            'glue:CreateTable',
            'glue:UpdateTable',
            'glue:GetTable',
            'glue:GetDatabase',
            's3:GetBucketLocation',
            's3:GetObject',
            's3:ListBucket',
            's3:PutObject',
          ],
          // Scoped in production by workgroup + bucket policy; the
          // AwsCustomResource policy framework doesn't let us inject
          // the concrete workgroup ARN here without tight coupling.
          resources: ['*'],
        }),
      ]),
    });
  }
}
