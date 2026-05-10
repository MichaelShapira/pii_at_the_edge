import * as cdk from 'aws-cdk-lib';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as athena from 'aws-cdk-lib/aws-athena';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { AthenaView } from './constructs/athena-view';

export interface AnalyticsStackProps extends cdk.StackProps {
  /**
   * Name of the findings S3 bucket (from `StorageStack`). The Glue
   * table location is set to `s3://<findingsBucketName>/findings/` and
   * partition projection's `storage.location.template` is wired to the
   * same bucket.
   */
  readonly findingsBucketName: string;

  /**
   * ARN of the findings S3 bucket. Used to scope the crawler's IAM role
   * so it can list and read from the findings prefix only.
   */
  readonly findingsBucketArn: string;
}

/**
 * Provisions the analytics layer backing requirements 9.x–11.x:
 *
 *  - Glue database `pii_findings_db` (Req 9.1).
 *  - Glue external table `findings` with the Parquet schema from the
 *    design and partition projection on `year/month/day` so
 *    partitions are resolved at query time without a crawler
 *    (Req 9.2, 9.3). `user_id` is a column inside each Parquet file,
 *    not a partition key.
 *  - Athena workgroup with encrypted results (SSE-S3 on the results
 *    bucket), a 1 GB per-query scan cap, and CloudWatch metrics
 *    enabled (Req 9.4).
 *  - A disabled-by-default Glue crawler as an operational fallback in
 *    case partition projection ever proves insufficient (Req 9.5).
 *  - Ten Athena views: five auditor/SecOps (Req 10.1–10.5) and five
 *    executive (Req 11.1–11.5), created via `AthenaView`.
 */
export class AnalyticsStack extends cdk.Stack {
  public readonly glueDatabaseName: string;
  public readonly glueTableName: string;
  public readonly workgroupName: string;
  public readonly athenaResultsBucket: s3.IBucket;

  constructor(scope: Construct, id: string, props: AnalyticsStackProps) {
    super(scope, id, props);

    const databaseName = 'pii_findings_db';
    const tableName = 'findings';
    const workgroupName = 'pii-findings-workgroup';
    this.glueDatabaseName = databaseName;
    this.glueTableName = tableName;
    this.workgroupName = workgroupName;

    const findingsS3Uri = `s3://${props.findingsBucketName}/findings/`;

    // ----- Athena query-results bucket -----
    // Separate bucket so the findings bucket's deny-unencrypted-put and
    // KMS policies don't interfere with Athena's internal writes.
    const athenaResultsBucket = new s3.Bucket(this, 'AthenaResultsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: false,
      autoDeleteObjects: true,
      lifecycleRules: [
        {
          id: 'expire-query-results',
          enabled: true,
          expiration: cdk.Duration.days(30),
        },
      ],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.athenaResultsBucket = athenaResultsBucket;

    // ----- Glue database (Req 9.1) -----
    const database = new glue.CfnDatabase(this, 'FindingsDatabase', {
      catalogId: cdk.Stack.of(this).account,
      databaseInput: {
        name: databaseName,
        description:
          'Glue database for PII findings emitted by the Chrome extension',
      },
    });

    // ----- Glue external table (Req 9.2, 9.3) -----
    const findingsTable = new glue.CfnTable(this, 'FindingsTable', {
      catalogId: cdk.Stack.of(this).account,
      databaseName,
      tableInput: {
        name: tableName,
        description:
          'PII findings emitted by the Chrome extension; partitioned by year/month/day (date-only; user_id is a column).',
        tableType: 'EXTERNAL_TABLE',
        parameters: {
          classification: 'parquet',
          'parquet.compression': 'SNAPPY',
          // Partition projection configuration (Req 9.3). Exactly the
          // values from the design document's table DDL.
          'projection.enabled': 'true',
          'projection.year.type': 'integer',
          'projection.year.range': '2024,2099',
          'projection.year.digits': '4',
          'projection.month.type': 'integer',
          'projection.month.range': '1,12',
          'projection.month.digits': '2',
          'projection.day.type': 'integer',
          'projection.day.range': '1,31',
          'projection.day.digits': '2',
          'storage.location.template':
            `s3://${props.findingsBucketName}/findings/year=\${year}/month=\${month}/day=\${day}/`,
        },
        partitionKeys: [
          { name: 'year', type: 'string' },
          { name: 'month', type: 'string' },
          { name: 'day', type: 'string' },
        ],
        storageDescriptor: {
          location: findingsS3Uri,
          inputFormat:
            'org.apache.hadoop.hive.ql.io.parquet.MapredParquetInputFormat',
          outputFormat:
            'org.apache.hadoop.hive.ql.io.parquet.MapredParquetOutputFormat',
          serdeInfo: {
            serializationLibrary:
              'org.apache.hadoop.hive.ql.io.parquet.serde.ParquetHiveSerDe',
            parameters: { 'serialization.format': '1' },
          },
          columns: [
            { name: 'finding_id', type: 'string' },
            { name: 'user_id', type: 'string' },
            { name: 'scan_timestamp', type: 'string' },
            { name: 'source_url', type: 'string' },
            { name: 'page_title', type: 'string' },
            { name: 'pii_category', type: 'string' },
            { name: 'matched_text', type: 'string' },
            { name: 'confidence_score', type: 'double' },
            { name: 'operating_point', type: 'string' },
            { name: 'extension_version', type: 'string' },
          ],
          compressed: true,
          storedAsSubDirectories: false,
        },
      },
    });
    findingsTable.addDependency(database);

    // ----- Athena workgroup (Req 9.4) -----
    const workgroup = new athena.CfnWorkGroup(this, 'FindingsWorkgroup', {
      name: workgroupName,
      description:
        'Workgroup for PII findings analytics; encrypted results + 1 GB per-query scan cap',
      state: 'ENABLED',
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: true,
        publishCloudWatchMetricsEnabled: true,
        // 1 GiB = 1_073_741_824 bytes. Enforces the per-query data-scan
        // cap from Req 9.4 so bad queries can't run away on cost.
        bytesScannedCutoffPerQuery: 1_073_741_824,
        resultConfiguration: {
          outputLocation: `s3://${athenaResultsBucket.bucketName}/results/`,
          encryptionConfiguration: {
            encryptionOption: 'SSE_S3',
          },
        },
      },
    });

    // ----- Disabled-by-default Glue crawler fallback (Req 9.5) -----
    // The primary path is partition projection on the `findings` table.
    // This crawler is provisioned (but not scheduled) so operators can
    // trigger it on demand if projection ever proves insufficient for a
    // query pattern. It is intentionally NOT scheduled.
    const crawlerRole = new iam.Role(this, 'FindingsCrawlerRole', {
      description:
        'Role for the (disabled-by-default) Glue crawler fallback over the findings prefix',
      assumedBy: new iam.ServicePrincipal('glue.amazonaws.com'),
    });
    crawlerRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSGlueServiceRole'),
    );
    crawlerRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['s3:GetObject', 's3:ListBucket'],
        resources: [
          props.findingsBucketArn,
          `${props.findingsBucketArn}/findings/*`,
        ],
      }),
    );
    // KMS read permissions so the crawler can decrypt findings objects
    // (the bucket uses SSE-KMS with the CMK provisioned in StorageStack).
    crawlerRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['kms:Decrypt', 'kms:DescribeKey'],
        resources: ['*'],
      }),
    );

    new glue.CfnCrawler(this, 'FindingsCrawler', {
      name: 'pii-findings-crawler',
      role: crawlerRole.roleArn,
      databaseName,
      description:
        'Disabled-by-default fallback crawler; primary partitioning is via projection on the findings table',
      targets: {
        s3Targets: [
          {
            path: findingsS3Uri,
          },
        ],
      },
      // Intentionally omit `schedule` so the crawler never runs
      // automatically. Operators can trigger it manually via
      // `StartCrawler` if projection ever stops being sufficient.
    });

    // ----- Auditor / SecOps views (Req 10.1–10.5) -----
    // SQL taken verbatim from the design document.
    new AthenaView(this, 'ViewFindingsByCategory', {
      workgroupName,
      databaseName,
      viewName: 'v_findings_by_category',
      selectSql: `CREATE OR REPLACE VIEW ${databaseName}.v_findings_by_category AS
SELECT pii_category, source_url, COUNT(*) AS finding_count
FROM ${databaseName}.findings
GROUP BY pii_category, source_url
ORDER BY finding_count DESC`,
    });

    new AthenaView(this, 'ViewFindingsByUser', {
      workgroupName,
      databaseName,
      viewName: 'v_findings_by_user',
      selectSql: `CREATE OR REPLACE VIEW ${databaseName}.v_findings_by_user AS
SELECT user_id,
       COUNT(*) AS finding_count,
       COUNT(DISTINCT source_url) AS distinct_source_url_count
FROM ${databaseName}.findings
GROUP BY user_id
ORDER BY finding_count DESC`,
    });

    new AthenaView(this, 'ViewHighConfidenceFindings', {
      workgroupName,
      databaseName,
      viewName: 'v_high_confidence_findings',
      selectSql: `CREATE OR REPLACE VIEW ${databaseName}.v_high_confidence_findings AS
SELECT matched_text, source_url, scan_timestamp, user_id,
       pii_category, confidence_score
FROM ${databaseName}.findings
WHERE confidence_score > 0.95`,
    });

    new AthenaView(this, 'ViewFindingsTimeline', {
      workgroupName,
      databaseName,
      viewName: 'v_findings_timeline',
      selectSql: `CREATE OR REPLACE VIEW ${databaseName}.v_findings_timeline AS
SELECT year, month, day, pii_category, COUNT(*) AS finding_count
FROM ${databaseName}.findings
GROUP BY year, month, day, pii_category
ORDER BY year, month, day, pii_category`,
    });

    new AthenaView(this, 'ViewSecretAndAccountFindings', {
      workgroupName,
      databaseName,
      viewName: 'v_secret_and_account_findings',
      selectSql: `CREATE OR REPLACE VIEW ${databaseName}.v_secret_and_account_findings AS
SELECT scan_timestamp, user_id, pii_category,
       matched_text, source_url, confidence_score
FROM ${databaseName}.findings
WHERE pii_category IN ('secret', 'account_number')
ORDER BY scan_timestamp DESC`,
    });

    // ----- Executive views (Req 11.1–11.5) -----
    new AthenaView(this, 'ViewExecTotalScans', {
      workgroupName,
      databaseName,
      viewName: 'v_exec_total_scans',
      selectSql: `CREATE OR REPLACE VIEW ${databaseName}.v_exec_total_scans AS
SELECT 'all_time' AS window_label,
       COUNT(DISTINCT scan_timestamp) AS total_scans,
       COUNT(*) AS total_findings,
       COUNT(DISTINCT user_id) AS total_users
FROM ${databaseName}.findings
UNION ALL
SELECT 'last_30_days' AS window_label,
       COUNT(DISTINCT scan_timestamp) AS total_scans,
       COUNT(*) AS total_findings,
       COUNT(DISTINCT user_id) AS total_users
FROM ${databaseName}.findings
WHERE from_iso8601_timestamp(scan_timestamp)
      >= current_timestamp - INTERVAL '30' DAY`,
    });

    new AthenaView(this, 'ViewExecPiiCaptureRate', {
      workgroupName,
      databaseName,
      viewName: 'v_exec_pii_capture_rate',
      selectSql: `CREATE OR REPLACE VIEW ${databaseName}.v_exec_pii_capture_rate AS
SELECT pii_category,
       COUNT(*) AS finding_count,
       100.0 * COUNT(*) / SUM(COUNT(*)) OVER () AS percent_of_total
FROM ${databaseName}.findings
GROUP BY pii_category
ORDER BY finding_count DESC`,
    });

    new AthenaView(this, 'ViewExecTopRiskyDomains', {
      workgroupName,
      databaseName,
      viewName: 'v_exec_top_risky_domains',
      selectSql: `CREATE OR REPLACE VIEW ${databaseName}.v_exec_top_risky_domains AS
SELECT
  regexp_extract(source_url, '^https?://([^/]+)', 1) AS domain,
  COUNT(*) AS finding_count
FROM ${databaseName}.findings
GROUP BY regexp_extract(source_url, '^https?://([^/]+)', 1)
ORDER BY finding_count DESC
LIMIT 20`,
    });

    new AthenaView(this, 'ViewExecOperatingPointDistribution', {
      workgroupName,
      databaseName,
      viewName: 'v_exec_operating_point_distribution',
      selectSql: `CREATE OR REPLACE VIEW ${databaseName}.v_exec_operating_point_distribution AS
SELECT operating_point, COUNT(DISTINCT scan_timestamp) AS scan_count
FROM ${databaseName}.findings
GROUP BY operating_point
ORDER BY scan_count DESC`,
    });

    new AthenaView(this, 'ViewExecAdoptionTrend', {
      workgroupName,
      databaseName,
      viewName: 'v_exec_adoption_trend',
      selectSql: `CREATE OR REPLACE VIEW ${databaseName}.v_exec_adoption_trend AS
SELECT
  date_trunc('week', from_iso8601_timestamp(scan_timestamp)) AS week_start,
  COUNT(DISTINCT user_id) AS active_users
FROM ${databaseName}.findings
GROUP BY date_trunc('week', from_iso8601_timestamp(scan_timestamp))
ORDER BY week_start`,
    });

    // Reference `workgroup` so users aren't left guessing whether it's
    // wired up; this also forces CloudFormation dependency ordering for
    // tooling that inspects the template.
    cdk.Tags.of(workgroup).add('component', 'pii-findings-analytics');

    // ----- Outputs -----
    new cdk.CfnOutput(this, 'GlueDatabaseName', {
      value: databaseName,
      description: 'Glue database holding the findings table and views',
    });
    new cdk.CfnOutput(this, 'AthenaWorkgroupName', {
      value: workgroupName,
      description: 'Athena workgroup to run findings queries against',
    });
    new cdk.CfnOutput(this, 'AthenaResultsBucketName', {
      value: athenaResultsBucket.bucketName,
      description: 'S3 bucket storing Athena query results',
    });
  }
}
