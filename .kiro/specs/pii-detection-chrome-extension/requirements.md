# Requirements Document

## Introduction

This feature is a Chrome browser extension that detects Personally Identifiable Information (PII) in web page text using the `openai/privacy-filter` model running locally via Transformers.js (WebGPU). Users can configure which PII categories to detect and tune the precision/recall tradeoff. Detected findings are serialized as Parquet files and uploaded to Amazon S3, where they are queryable via Amazon Athena. A companion AWS CDK project provisions all required cloud infrastructure, including Amazon Cognito for user authentication, S3 for storage, Glue Data Catalog for schema management, and Athena for querying.

## Glossary

- **Extension**: The Chrome browser extension described in this document.
- **Privacy_Filter**: The `openai/privacy-filter` token-classification model running in-browser via Transformers.js.
- **PII_Category**: One of the eight span categories the Privacy_Filter model can detect: `account_number`, `private_address`, `private_email`, `private_person`, `private_phone`, `private_url`, `private_date`, `secret`.
- **Finding**: A single detected PII span, including its category, confidence score, matched text, source URL, and timestamp.
- **Findings_Batch**: A collection of Findings from a single scan session, serialized as a Parquet file.
- **Operating_Point**: A named precision/recall calibration preset controlling the Viterbi decoder bias parameters of the Privacy_Filter model (e.g., `high_precision`, `balanced`, `high_recall`).
- **Settings_Panel**: The extension options page where users configure PII categories and the Operating_Point.
- **Cognito_Auth**: The Amazon Cognito User Pool used to authenticate Extension users before uploading to S3.
- **Upload_Service**: The in-extension module responsible for serializing Findings_Batches to Parquet and uploading them to S3.
- **CDK_Stack**: The AWS CDK application that provisions all cloud infrastructure.
- **Athena_Database**: The AWS Glue Data Catalog database that organizes Athena tables and views over the S3 data.
- **Findings_Table**: The Athena external table pointing to Parquet files in S3.
- **Auditor**: A person with read access to Athena who reviews PII findings for compliance or security purposes.
- **Executive_Summary_View**: An Athena view that aggregates findings into high-level metrics for leadership reporting.
- **Redaction**: The in-browser process of replacing detected PII spans in the page DOM with a Masking_Character, performed client-side only without modifying the server's page source.
- **Masking_Character**: The single character used to replace each character of a detected PII span during Redaction. Supported values are `*` (asterisk) and `?` (question mark).
- **Scan_Trigger**: A configurable event that causes the Extension to invoke PII detection. Supported triggers are: extension icon click, Enter key in editable fields, right-click (contextmenu), user-defined keyboard shortcut, and form submit.
- **Editable_Field**: A DOM element into which a user can type text, specifically: `<textarea>`, `<input>` elements of text-like types (`text`, `search`, `email`, `url`, `tel`, `password`), and elements with `contenteditable="true"`.
- **Commands_API**: The Chrome Extensions `chrome.commands` API used to declare keyboard shortcuts, configurable by the user at `chrome://extensions/shortcuts`.

---

## Requirements

### Requirement 1: PII Detection in the Browser

**User Story:** As a user, I want the Extension to scan the text of the current web page for PII, so that I can identify privacy risks in content I am viewing.

#### Acceptance Criteria

1. WHEN the user activates the Extension on a web page, THE Extension SHALL extract all visible text content from the active browser tab's DOM.
2. WHEN text is extracted, THE Privacy_Filter SHALL classify each token in the extracted text and identify spans belonging to enabled PII_Categories.
3. WHILE the Privacy_Filter is processing text, THE Extension SHALL display a loading indicator to the user.
4. WHEN classification is complete, THE Extension SHALL display the count of Findings grouped by PII_Category in the extension popup.
5. IF the extracted text exceeds 128,000 tokens, THEN THE Extension SHALL split the text into chunks of at most 128,000 tokens and process each chunk sequentially, preserving character offsets.
6. IF the Privacy_Filter model files are not yet cached locally, THEN THE Extension SHALL download the model from Hugging Face and display download progress to the user before running inference.
7. THE Privacy_Filter SHALL run entirely in the browser using Transformers.js with WebGPU acceleration where available, falling back to WASM when WebGPU is unavailable.

---

### Requirement 2: Configurable PII Category Detection

**User Story:** As a user, I want to enable or disable detection for each PII category individually, so that I can focus on the types of PII relevant to my use case.

#### Acceptance Criteria

1. THE Settings_Panel SHALL present a toggle control for each of the eight PII_Categories: `account_number`, `private_address`, `private_email`, `private_person`, `private_phone`, `private_url`, `private_date`, and `secret`.
2. WHEN a user changes the enabled state of a PII_Category toggle, THE Settings_Panel SHALL persist the new state to Chrome's `storage.sync` API immediately.
3. WHEN the Extension performs a scan, THE Privacy_Filter SHALL only report Findings whose PII_Category is currently enabled in the user's settings.
4. THE Settings_Panel SHALL display all eight PII_Category toggles in the enabled state by default on first installation.
5. IF `storage.sync` is unavailable, THEN THE Extension SHALL fall back to `storage.local` and notify the user that settings will not sync across devices.
6. THE Settings_Panel SHALL additionally expose configuration controls for Redaction (see Requirement 13) and Scan_Triggers (see Requirement 14), and SHALL persist changes to those controls using the same `storage.sync` mechanism.

---

### Requirement 3: Configurable Precision/Recall Operating Point

**User Story:** As a user, I want to set the sensitivity level of PII detection, so that I can balance between catching more PII (high recall) and reducing false positives (high precision).

#### Acceptance Criteria

1. THE Settings_Panel SHALL present a selector control offering three Operating_Points: `high_precision`, `balanced`, and `high_recall`.
2. WHEN a user selects an Operating_Point, THE Settings_Panel SHALL persist the selection to Chrome's `storage.sync` API immediately.
3. WHEN the Extension performs a scan, THE Privacy_Filter SHALL apply the Viterbi decoder bias parameters corresponding to the selected Operating_Point.
4. THE Settings_Panel SHALL set `balanced` as the default Operating_Point on first installation.
5. THE Settings_Panel SHALL display a plain-language description of each Operating_Point explaining the tradeoff between precision and recall.

---

### Requirement 4: Findings Serialization to Parquet

**User Story:** As a user, I want my PII findings to be stored as Parquet files, so that they can be efficiently queried at scale in Amazon Athena.

#### Acceptance Criteria

1. WHEN a scan session produces at least one Finding, THE Upload_Service SHALL serialize the Findings_Batch into a Parquet file before uploading.
2. THE Upload_Service SHALL include the following fields in each Parquet row: `finding_id` (UUID), `user_id` (Cognito subject), `scan_timestamp` (ISO 8601 UTC), `source_url`, `page_title`, `pii_category`, `matched_text`, `confidence_score` (float), `operating_point`, `extension_version`.
3. THE Upload_Service SHALL partition Parquet files in S3 using the path pattern `findings/year=YYYY/month=MM/day=DD/user_id=<sub>/` to support Athena partition pruning.
4. THE Upload_Service SHALL name each Parquet file using the pattern `<scan_timestamp_epoch_ms>_<uuid4>.parquet` to ensure uniqueness.
5. IF Parquet serialization fails, THEN THE Upload_Service SHALL retain the raw findings in `storage.local` and retry serialization on the next Extension activation.

---

### Requirement 5: Amazon Cognito Authentication

**User Story:** As a user, I want to authenticate with Amazon Cognito before uploading findings, so that my data is securely associated with my identity and access is controlled.

#### Acceptance Criteria

1. WHEN the user attempts to upload findings for the first time, THE Extension SHALL redirect the user to the Cognito Hosted UI login page using the OAuth 2.0 Authorization Code flow with PKCE.
2. WHEN authentication succeeds, THE Extension SHALL store the Cognito ID token and refresh token in Chrome's `storage.local` using AES-GCM encryption with a key derived from the extension's origin.
3. WHEN the ID token is within 5 minutes of expiry, THE Upload_Service SHALL use the stored refresh token to obtain a new ID token before uploading.
4. IF the refresh token is expired or revoked, THEN THE Extension SHALL prompt the user to re-authenticate before allowing uploads.
5. THE Extension SHALL use the Cognito ID token as a bearer token when requesting temporary AWS credentials from the Cognito Identity Pool for S3 uploads.
6. WHEN the user clicks "Sign Out" in the Settings_Panel, THE Extension SHALL revoke the refresh token via the Cognito `/oauth2/revoke` endpoint and clear all stored tokens.

---

### Requirement 6: Upload Findings to Amazon S3

**User Story:** As a user, I want my findings to be automatically uploaded to S3 after each scan, so that they are available for centralized analysis without manual intervention.

#### Acceptance Criteria

1. WHEN a Parquet file is ready and the user is authenticated, THE Upload_Service SHALL upload the file to the configured S3 bucket using the AWS SDK with the temporary credentials obtained from the Cognito Identity Pool.
2. THE Upload_Service SHALL apply server-side encryption using AWS KMS (`aws:kms`) to all uploaded Parquet files.
3. WHEN an upload succeeds, THE Extension SHALL display a confirmation notification to the user and remove the pending file from `storage.local`.
4. IF an upload fails due to a transient network error, THEN THE Upload_Service SHALL retry the upload up to 3 times with exponential backoff starting at 2 seconds.
5. IF an upload fails after 3 retries, THEN THE Upload_Service SHALL retain the Parquet file in `storage.local` and notify the user that the upload will be retried on the next Extension activation.
6. THE Upload_Service SHALL enforce a maximum pending queue size of 50 Parquet files in `storage.local`; WHEN the queue is full, THE Extension SHALL warn the user and pause new scans until uploads succeed.

---

### Requirement 7: CDK Infrastructure — Cognito User Pool

**User Story:** As an administrator, I want Cognito infrastructure provisioned by CDK, so that user authentication is managed consistently and reproducibly.

#### Acceptance Criteria

1. THE CDK_Stack SHALL create an Amazon Cognito User Pool with email as the required sign-in attribute and self-registration disabled.
2. THE CDK_Stack SHALL create a Cognito User Pool Client configured for the Authorization Code flow with PKCE, with allowed OAuth scopes `openid`, `email`, and `profile`.
3. THE CDK_Stack SHALL create a Cognito Identity Pool that grants authenticated users an IAM role with `s3:PutObject` permission scoped to the findings prefix of the Findings S3 bucket.
4. THE CDK_Stack SHALL create an initial Cognito user with username `michshap` and temporary password `Welcome@!`, with a flag requiring password change on first login.
5. THE CDK_Stack SHALL output the User Pool ID, User Pool Client ID, Identity Pool ID, and Cognito domain as CloudFormation outputs.

---

### Requirement 8: CDK Infrastructure — S3 Findings Bucket

**User Story:** As an administrator, I want an S3 bucket provisioned by CDK following best practices for Athena querying, so that findings are stored securely and efficiently.

#### Acceptance Criteria

1. THE CDK_Stack SHALL create an S3 bucket with versioning enabled, server-side encryption using a customer-managed KMS key, and public access fully blocked.
2. THE CDK_Stack SHALL configure an S3 lifecycle rule to transition Parquet files to S3 Intelligent-Tiering after 30 days.
3. THE CDK_Stack SHALL enable S3 server access logging to a separate logging bucket.
4. THE CDK_Stack SHALL apply a bucket policy that denies any `s3:PutObject` request that does not include the `x-amz-server-side-encryption` header.
5. THE CDK_Stack SHALL output the S3 bucket name and KMS key ARN as CloudFormation outputs.

---

### Requirement 9: CDK Infrastructure — Athena Database and Findings Table

**User Story:** As an auditor, I want an Athena database and table provisioned by CDK, so that I can query PII findings using standard SQL without manual schema setup.

#### Acceptance Criteria

1. THE CDK_Stack SHALL create an AWS Glue Data Catalog database named `pii_findings_db`.
2. THE CDK_Stack SHALL create a Glue external table named `findings` in `pii_findings_db` with the schema matching the Parquet fields defined in Requirement 4, Criterion 2, partitioned by `year`, `month`, `day`, and `user_id`.
3. THE CDK_Stack SHALL configure the Glue table to use the Parquet SerDe and point to the `findings/` prefix of the Findings S3 bucket.
4. THE CDK_Stack SHALL create an Athena workgroup with query result output directed to a dedicated S3 prefix and enforce per-query data scanned limits of 1 GB.
5. WHEN the CDK_Stack is deployed, THE CDK_Stack SHALL run an AWS Glue crawler to populate initial partition metadata so that Athena queries return results without requiring manual `MSCK REPAIR TABLE`.

---

### Requirement 10: Athena Views for Auditors and SecOps

**User Story:** As an auditor or SecOps analyst, I want pre-built Athena views that surface actionable findings, so that I can investigate PII exposure without writing complex SQL.

#### Acceptance Criteria

1. THE CDK_Stack SHALL create an Athena named query (view) `v_findings_by_category` that returns the total Finding count grouped by `pii_category` and `source_url`, ordered by count descending.
2. THE CDK_Stack SHALL create an Athena named query (view) `v_findings_by_user` that returns the total Finding count and distinct source URL count grouped by `user_id`, ordered by Finding count descending.
3. THE CDK_Stack SHALL create an Athena named query (view) `v_high_confidence_findings` that returns all Findings with `confidence_score` greater than 0.95, including `matched_text`, `source_url`, `scan_timestamp`, and `user_id`.
4. THE CDK_Stack SHALL create an Athena named query (view) `v_findings_timeline` that returns daily Finding counts grouped by `pii_category` and `year`/`month`/`day`, ordered chronologically.
5. THE CDK_Stack SHALL create an Athena named query (view) `v_secret_and_account_findings` that returns all Findings where `pii_category` is `secret` or `account_number`, sorted by `scan_timestamp` descending, for rapid triage of the highest-risk categories.

---

### Requirement 11: Athena Views for Executive Summary

**User Story:** As an executive, I want summary views in Athena that show the overall effectiveness of the PII detection tool, so that I can assess privacy risk posture and tool adoption.

#### Acceptance Criteria

1. THE CDK_Stack SHALL create an Athena named query (view) `v_exec_total_scans` that returns the total number of distinct scan sessions, total Findings, and total distinct users over all time and over the last 30 days.
2. THE CDK_Stack SHALL create an Athena named query (view) `v_exec_pii_capture_rate` that returns, for each `pii_category`, the total Finding count and the percentage of all Findings that category represents, to show which PII types are most prevalent.
3. THE CDK_Stack SHALL create an Athena named query (view) `v_exec_top_risky_domains` that returns the top 20 source domains (extracted from `source_url`) ranked by total Finding count, to identify the highest-risk web properties.
4. THE CDK_Stack SHALL create an Athena named query (view) `v_exec_operating_point_distribution` that returns the count of scans grouped by `operating_point`, to show how users are configuring sensitivity.
5. THE CDK_Stack SHALL create an Athena named query (view) `v_exec_adoption_trend` that returns the count of distinct active users per calendar week, ordered chronologically, to track tool adoption over time.

---

### Requirement 12: Extension Packaging and Distribution

**User Story:** As a user, I want to install the Extension from a distributable package, so that I can use it without building from source.

#### Acceptance Criteria

1. THE Extension SHALL be packaged as a Chrome Extension Manifest V3 compliant `.crx` file or unpacked directory loadable via `chrome://extensions`.
2. THE Extension SHALL declare only the minimum required permissions: `activeTab`, `storage`, `identity`, and `notifications`.
3. THE Extension SHALL include a Content Security Policy in `manifest.json` that restricts script sources to `'self'` and the Cognito domain, and disallows `eval`.
4. THE Extension SHALL bundle the Privacy_Filter model weights using the Transformers.js `env.allowLocalModels` mechanism so that model files are served from the extension's own origin after the initial download.
5. IF the browser does not support WebGPU, THEN THE Extension SHALL display a one-time notification informing the user that inference will use WASM and may be slower.

---

### Requirement 13: Optional PII Redaction in the Page DOM

**User Story:** As a user, I want the Extension to optionally replace detected PII on the page with a masking character, so that I can visually obscure sensitive content while reading or sharing my screen.

#### Acceptance Criteria

1. THE Settings_Panel SHALL present a toggle control labeled "Redact detected PII" that enables or disables Redaction, with Redaction disabled by default on first installation.
2. WHERE Redaction is enabled, THE Settings_Panel SHALL present a selector offering two Masking_Character options (`*` and `?`), defaulting to `*` on first installation.
3. WHERE Redaction is enabled AND a scan completes, THE Extension SHALL replace each character of every Finding's span in the page DOM with the selected Masking_Character, preserving the original character length of the span.
4. WHERE Redaction is enabled, THE Extension SHALL only mask Findings whose PII_Category is currently enabled in the Settings_Panel.
5. WHERE Redaction is enabled, THE Extension SHALL apply Redaction to DOM text nodes only, and SHALL NOT modify the values of Editable_Fields unless the user has explicitly enabled the "Also redact input fields" opt-in control in the Settings_Panel.
6. THE Extension SHALL provide an "Undo redaction" action in the extension popup that restores the original text of all spans masked during the active browser tab session.
7. THE Extension SHALL perform Redaction exclusively as a client-side DOM mutation in the user's browser and SHALL NOT transmit masked content back to the origin server or alter the page's underlying HTTP response.
8. WHEN a Finding is included in a Findings_Batch for upload, THE Upload_Service SHALL populate the `matched_text` field with the original unmasked span text regardless of whether Redaction was applied to the DOM, so that Auditors can review the actual detected content.
9. IF the Extension cannot locate the DOM node for a Finding at Redaction time (for example because the page has mutated), THEN THE Extension SHALL skip Redaction for that Finding and log a warning to the extension console without blocking the remaining Findings.

---

### Requirement 14: Configurable Scan Triggers

**User Story:** As a user, I want to configure when the Extension scans for PII, so that scans happen at the moments that match my workflow instead of only on manual activation.

#### Acceptance Criteria

1. WHEN the user clicks the Extension's toolbar icon, THE Extension SHALL initiate a scan of the active tab.
2. THE Settings_Panel SHALL present an independent enable/disable toggle for each of the following Scan_Triggers: `icon_click` (always enabled and non-configurable), `enter_key`, `context_menu`, `keyboard_shortcut`, and `form_submit`.
3. THE Settings_Panel SHALL set `icon_click` enabled, `enter_key` disabled, `context_menu` enabled, `keyboard_shortcut` enabled, and `form_submit` disabled as the default Scan_Trigger configuration on first installation.
4. WHERE the `enter_key` Scan_Trigger is enabled AND the user presses the Enter key inside an Editable_Field, THE Extension SHALL scan the current value of that Editable_Field before the field's default submission behavior is handled.
5. WHERE the `context_menu` Scan_Trigger is enabled, THE Extension SHALL register a browser context menu item labeled "Scan for PII" that, WHEN selected by the user, initiates a scan of the active tab.
6. WHERE the `keyboard_shortcut` Scan_Trigger is enabled, THE Extension SHALL declare a command in `manifest.json` via the Commands_API with a default key binding of `Ctrl+Shift+P` (chosen to avoid conflict with the browser's `Ctrl+R` reload shortcut) that, WHEN pressed by the user, initiates a scan of the active tab.
7. THE Settings_Panel SHALL display instructions directing users to `chrome://extensions/shortcuts` to customize the keyboard shortcut, because Chrome requires shortcut reassignment to occur in that page rather than in the extension's own UI.
8. WHERE the `form_submit` Scan_Trigger is enabled AND a `submit` event fires on a `<form>` element in the active tab, THE Extension SHALL scan the text content of all Editable_Fields within that form before the submission completes.
9. WHEN any Scan_Trigger other than `icon_click` initiates a scan, THE Privacy_Filter SHALL apply the currently selected Operating_Point and SHALL only report Findings whose PII_Category is currently enabled in the Settings_Panel.
10. IF two Scan_Triggers fire within 500 milliseconds of each other for the same target (for example, Enter key followed by form submit), THEN THE Extension SHALL coalesce the events and perform only one scan to avoid duplicate Findings.
