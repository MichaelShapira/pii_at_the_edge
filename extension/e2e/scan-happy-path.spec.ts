/**
 * E2E — Scan happy path against LocalStack (Task 25.1).
 *
 * Flow: Chromium boots with the unpacked `dist/` extension → fixture page
 * opens → test dispatches a `scan/request` message to the SW (the same
 * discriminator the toolbar icon and keyboard command route through) →
 * suite polls LocalStack S3 for a Parquet object under the expected
 * partition and asserts SSE-KMS was used.
 *
 * Requirements validated: 1.1, 4.1, 4.3, 6.1, 6.2. See `README.md` for run
 * instructions; specs self-skip unless `RUN_E2E=1` is set.
 */

import { expect, test, type BrowserContext } from '@playwright/test';
import { S3Client, ListObjectsV2Command, HeadObjectCommand } from '@aws-sdk/client-s3';

const BUCKET = process.env.E2E_FINDINGS_BUCKET ?? 'pii-findings-local';
const ENDPOINT = process.env.LOCALSTACK_ENDPOINT ?? 'http://localhost:4566';
const PARTITION_PREFIX = 'findings/year=';

// Self-skip when LocalStack isn't configured. Keeps CI green until the
// infra task wires up a LocalStack service; set `RUN_E2E=1` locally.
test.skip(
  process.env.RUN_E2E !== '1',
  'LocalStack e2e suite is opt-in; set RUN_E2E=1 to run.',
);

const s3 = new S3Client({
  endpoint: ENDPOINT,
  region: 'us-east-1',
  forcePathStyle: true,
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
});

async function findParquetKey(ctx: BrowserContext): Promise<string> {
  // Poll for up to ~20s; the scan pipeline (extract → infer → parquet →
  // upload) can take a few seconds on first load because the model is
  // fetched from `assets/model/`.
  void ctx; // reserved for future per-context cleanup
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const res = await s3.send(
      new ListObjectsV2Command({ Bucket: BUCKET, Prefix: PARTITION_PREFIX }),
    );
    const match = (res.Contents ?? []).find((o) => o.Key?.endsWith('.parquet'));
    if (match?.Key) return match.Key;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`No Parquet object appeared under ${PARTITION_PREFIX} in bucket ${BUCKET}`);
}

test('scanning a seeded page uploads a Parquet object to the expected partition', async ({
  context,
  page,
}) => {
  await page.goto('/sample-page.html');

  // Trigger the scan by dispatching the same message the popup/command
  // handler sends. We evaluate in the page's world and call
  // `chrome.runtime.sendMessage` on the extension's externally-connectable
  // ID — but a simpler, first-party path is to click the toolbar icon via
  // the extension's popup. Chromium doesn't expose the toolbar in
  // automation, so we use the SW's `chrome.runtime.sendMessage` bridge
  // from the content script's world.
  //
  // The content script listens on the same `scan/request` discriminator
  // and runs the pipeline locally; see `src/content/content-script.ts`.
  await page.evaluate(() => {
    // `chrome` is injected into every page by the extension's content
    // script; this call is a no-op on pages that don't have the CS
    // attached yet — the `page.goto` above ensures it is.
    (window as unknown as { chrome?: typeof chrome }).chrome?.runtime?.sendMessage({
      type: 'scan/request',
      trigger: 'icon_click',
      timestamp: Date.now(),
    });
  });

  const key = await findParquetKey(context);
  expect(key).toMatch(
    /^findings\/year=\d{4}\/month=\d{2}\/day=\d{2}\/user_id=[^/]+\/\d+_[0-9a-f-]+\.parquet$/,
  );

  // Requirement 6.2 — the uploaded object must be encrypted with SSE-KMS.
  const head = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
  expect(head.ServerSideEncryption).toBe('aws:kms');
  expect(head.SSEKMSKeyId).toBeTruthy();
});
