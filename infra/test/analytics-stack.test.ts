import { describe, test, expect } from 'vitest';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { AnalyticsStack } from '../lib/analytics-stack';

/**
 * Snapshot + structural tests for the analytics stack.
 *
 * Requirements:
 *  - 9.1: Glue database `pii_findings_db`
 *  - 9.2: Glue table with the findings Parquet schema
 *  - 9.3: Partition projection on year/month/day (date-only; user_id is a column, not a partition)
 *  - 9.4: Athena workgroup with encrypted results + 1 GB scan cap
 *  - 9.5: Disabled-by-default Glue crawler fallback
 *  - 10.1–10.5: 5 auditor/SecOps views
 *  - 11.1–11.5: 5 executive views
 */

function synth(): Template {
  const app = new cdk.App();
  const stack = new AnalyticsStack(app, 'TestAnalytics', {
    env: { account: '111111111111', region: 'us-east-1' },
    findingsBucketName: 'test-findings-bucket',
    findingsBucketArn: 'arn:aws:s3:::test-findings-bucket',
  });
  return Template.fromStack(stack);
}

function synthStack(): { template: Template; stack: AnalyticsStack } {
  const app = new cdk.App();
  const stack = new AnalyticsStack(app, 'TestAnalytics', {
    env: { account: '111111111111', region: 'us-east-1' },
    findingsBucketName: 'test-findings-bucket',
    findingsBucketArn: 'arn:aws:s3:::test-findings-bucket',
  });
  return { template: Template.fromStack(stack), stack };
}

describe('AnalyticsStack', () => {
  test('synth matches snapshot', () => {
    expect(synth().toJSON()).toMatchSnapshot();
  });

  test('provisions Glue database named pii_findings_db', () => {
    const template = synth();
    template.resourceCountIs('AWS::Glue::Database', 1);
    template.hasResourceProperties('AWS::Glue::Database', {
      DatabaseInput: Match.objectLike({ Name: 'pii_findings_db' }),
    });
  });

  test('Glue table has the 10-column Parquet schema with the right partition keys', () => {
    const template = synth();
    template.resourceCountIs('AWS::Glue::Table', 1);
    template.hasResourceProperties('AWS::Glue::Table', {
      DatabaseName: 'pii_findings_db',
      TableInput: Match.objectLike({
        Name: 'findings',
        TableType: 'EXTERNAL_TABLE',
        PartitionKeys: [
          { Name: 'year', Type: 'string' },
          { Name: 'month', Type: 'string' },
          { Name: 'day', Type: 'string' },
        ],
        StorageDescriptor: Match.objectLike({
          Location: 's3://test-findings-bucket/findings/',
          InputFormat:
            'org.apache.hadoop.hive.ql.io.parquet.MapredParquetInputFormat',
          OutputFormat:
            'org.apache.hadoop.hive.ql.io.parquet.MapredParquetOutputFormat',
          SerdeInfo: Match.objectLike({
            SerializationLibrary:
              'org.apache.hadoop.hive.ql.io.parquet.serde.ParquetHiveSerDe',
          }),
          Columns: Match.arrayWith([
            { Name: 'finding_id', Type: 'string' },
            { Name: 'user_id', Type: 'string' },
            { Name: 'scan_timestamp', Type: 'string' },
            { Name: 'source_url', Type: 'string' },
            { Name: 'page_title', Type: 'string' },
            { Name: 'pii_category', Type: 'string' },
            { Name: 'matched_text', Type: 'string' },
            { Name: 'confidence_score', Type: 'double' },
            { Name: 'operating_point', Type: 'string' },
            { Name: 'extension_version', Type: 'string' },
          ]),
        }),
      }),
    });
  });

  test('Glue table has partition projection with year 2024-2099 (date-only)', () => {
    const template = synth();
    template.hasResourceProperties('AWS::Glue::Table', {
      TableInput: Match.objectLike({
        Parameters: Match.objectLike({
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
            's3://test-findings-bucket/findings/year=${year}/month=${month}/day=${day}/',
          'parquet.compression': 'SNAPPY',
          classification: 'parquet',
        }),
      }),
    });
  });

  test('Athena workgroup enforces 1 GB per-query scan cap and encrypts results', () => {
    const template = synth();
    template.resourceCountIs('AWS::Athena::WorkGroup', 1);
    template.hasResourceProperties('AWS::Athena::WorkGroup', {
      Name: 'pii-findings-workgroup',
      State: 'ENABLED',
      WorkGroupConfiguration: Match.objectLike({
        EnforceWorkGroupConfiguration: true,
        PublishCloudWatchMetricsEnabled: true,
        BytesScannedCutoffPerQuery: 1_073_741_824,
        ResultConfiguration: Match.objectLike({
          EncryptionConfiguration: { EncryptionOption: 'SSE_S3' },
        }),
      }),
    });
  });

  test('provisions a Glue crawler fallback that is NOT scheduled', () => {
    const template = synth();
    template.resourceCountIs('AWS::Glue::Crawler', 1);
    const crawlers = template.findResources('AWS::Glue::Crawler');
    const crawler = Object.values(crawlers)[0] as {
      Properties: Record<string, unknown>;
    };
    // Targets the findings prefix.
    expect(JSON.stringify(crawler.Properties.Targets)).toContain(
      's3://test-findings-bucket/findings/',
    );
    // No Schedule property → the crawler only runs when triggered manually.
    expect(crawler.Properties.Schedule).toBeUndefined();
  });

  test('Athena results bucket is a distinct S3 bucket with encryption and lifecycle', () => {
    const template = synth();
    // Exactly one bucket — the Athena results bucket. (The findings
    // bucket is provisioned by StorageStack, not AnalyticsStack.)
    template.resourceCountIs('AWS::S3::Bucket', 1);
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: Match.objectLike({
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      }),
      LifecycleConfiguration: Match.objectLike({
        Rules: Match.arrayWith([
          Match.objectLike({
            Status: 'Enabled',
            ExpirationInDays: 30,
          }),
        ]),
      }),
    });
  });

  test('provisions exactly 10 Custom::AthenaView resources (5 auditor + 5 executive)', () => {
    const template = synth();
    template.resourceCountIs('Custom::AthenaView', 10);
  });

  test('view SQL contains all expected view names and key fragments', () => {
    const template = synth();
    const views = template.findResources('Custom::AthenaView');
    const allSql = Object.values(views)
      .map((v) => JSON.stringify((v as { Properties: unknown }).Properties))
      .join('\n');

    // 5 auditor/SecOps views (Req 10.1–10.5).
    expect(allSql).toContain('v_findings_by_category');
    expect(allSql).toContain('v_findings_by_user');
    expect(allSql).toContain('v_high_confidence_findings');
    expect(allSql).toContain('v_findings_timeline');
    expect(allSql).toContain('v_secret_and_account_findings');

    // 5 executive views (Req 11.1–11.5).
    expect(allSql).toContain('v_exec_total_scans');
    expect(allSql).toContain('v_exec_pii_capture_rate');
    expect(allSql).toContain('v_exec_top_risky_domains');
    expect(allSql).toContain('v_exec_operating_point_distribution');
    expect(allSql).toContain('v_exec_adoption_trend');

    // Spot-check distinctive SQL fragments from design.md so we catch
    // accidental paraphrasing.
    expect(allSql).toContain('confidence_score > 0.95');
    expect(allSql).toContain("pii_category IN ('secret', 'account_number')");
    expect(allSql).toContain("INTERVAL '30' DAY");
    expect(allSql).toContain("regexp_extract(source_url, '^https?://([^/]+)', 1)");
    expect(allSql).toContain("date_trunc('week', from_iso8601_timestamp(scan_timestamp))");
  });

  test('each AthenaView custom resource runs Athena startQueryExecution against the workgroup', () => {
    const template = synth();
    const views = template.findResources('Custom::AthenaView');
    const entries = Object.values(views);
    expect(entries.length).toBe(10);
    for (const v of entries) {
      const props = (v as { Properties: Record<string, unknown> }).Properties;
      const createCall = JSON.stringify(props.Create ?? '');
      const updateCall = JSON.stringify(props.Update ?? '');
      expect(createCall).toContain('startQueryExecution');
      expect(createCall).toContain('pii-findings-workgroup');
      expect(updateCall).toContain('startQueryExecution');
      expect(updateCall).toContain('pii-findings-workgroup');
    }
  });

  test('emits CloudFormation outputs for database, workgroup, and results bucket', () => {
    const template = synth();
    template.hasOutput('GlueDatabaseName', {});
    template.hasOutput('AthenaWorkgroupName', {});
    template.hasOutput('AthenaResultsBucketName', {});
  });

  test('exposes public readonly accessors on the stack', () => {
    const { stack } = synthStack();
    expect(stack.glueDatabaseName).toBe('pii_findings_db');
    expect(stack.glueTableName).toBe('findings');
    expect(stack.workgroupName).toBe('pii-findings-workgroup');
    expect(stack.athenaResultsBucket).toBeDefined();
  });
});
