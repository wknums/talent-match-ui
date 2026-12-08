# Talent Matching Platform - Frontend

A production-grade frontend for an Azure-hosted AI-powered job application scoring system. This application provides recruiters, hiring managers, and administrators with comprehensive tools to manage jobs, upload applications, monitor AI-powered scoring pipelines, and review candidate assessments.

> **Scoring backends.** The client supports two scoring modes selected by env vars:
> - **Sequential mode** (`AWR_SEQ_API_ENDPOINT`) — individual `POST /assess/passthrough` calls. Stack B production scoring uses a continuously replenished in-process pool; upload sizes do not limit scheduling.
> - **Platform mode** (`AWR_PLATFORM_API_ENDPOINT`) — asynchronous batched submission + polling against a Service Bus + Durable Functions backend. Orchestration (queueing, fan-out per CV, retries) lives on the platform. The client only submits, reconciles, and reports.
>
> The full client ↔ platform ↔ engine contract is documented in
> [specs/008-platform-mode-shift/platform-contract.md](specs/008-platform-mode-shift/platform-contract.md). Platform and engine teams build against that document. Any change to wire format, headers, or storage layout must be made there first.

## Features

- **Dashboard Overview**: Real-time system statistics and job monitoring
- **Job Management**: Create jobs with custom rubrics, must-have requirements, and scoring configurations
- **Bulk Upload**: Upload thousands of applications with drag-and-drop interface
- **AI Scoring Pipeline**: Monitor multi-stage processing (extraction → scoring → aggregation)
- **Smart Lists**: Dynamic longlist, shortlist, and exclusion lists with filtering
- **Detailed Assessments**: Drill-down into individual applications with evidence-based scoring
- **Variance Analysis**: Identify applications requiring manual review based on score variance
- **Audit Trail**: Complete traceability of all decisions and processing events

The Stack B job detail header displays the job code and full unique job ID beneath the title,
so recruiters can distinguish jobs with the same title. Both identifiers remain visible and
wrap on smaller screens.

## Stack B continuous sequential scoring

Set `AWR_MAX_PARALLEL` to the number of production document assessments allowed
concurrently in each Stack B application instance. The default is `1`; for
example, `10` permits ten documents across all eligible jobs, not ten per upload.
Leave `AWR_PLATFORM_API_ENDPOINT` unset (or equal to `AWR_SEQ_API_ENDPOINT`).
No separate worker host, broker, or platform batch API is required.

- Uploads are staged as `Uploading` until every accepted document has been saved,
  then published together as `Queued`. Only ready, non-test applications for
  active jobs with an approved current rubric and production-approved prompt
  are eligible. The job configuration and prompt ID are captured when claimed.
  Both legacy category arrays and `rubric-v2` objects are supported. A v2 object
  must declare `schemaVersion: "rubric-v2"`, a non-empty `categories` array, and
  an `items` array (which may be empty); approval still owns content validation.
  Readers also accept PascalCase property names from older Blazor saves.
  New Blazor saves serialize canonical camelCase keys, including nested
  categories and items. Existing approved rubrics do not need to be rewritten.
- The existing server runs one bounded pool for its lifetime. It wakes after an
  upload, explicit process request, or retry, and checks the database every
  second for additional work. A completed or failed assessment immediately
  frees a slot for the next oldest queued application.
- `POST /api/jobs/{jobId}/process` returns `202 Accepted` promptly, with
  `processed: 0`, `queued`, `total`, and `errors` in sequential mode. The
  `Location` header points to the job's applications resource. Poll that resource
  for completion; closing the browser does not stop the pool.
- A slot covers all configured scoring runs, existing automatic retries, and
  result persistence for one document. Failed assessments enter Failure Queue;
  use the existing retry action to return them to `Queued`. Polling is read-only
  and never deletes failed applications.
- Application rows carry an owner and a lease (`AWR_SCORING_LEASE_SECONDS`,
  default four minutes), renewed every twenty seconds. A renewal that fails is
  retried (five attempts with a growing pause) and then tried again at each
  heartbeat while the lease is still valid, so a brief database or network
  problem does not stop the scoring; a lease that is no longer owned stops it
  at once. Conditional claims prevent two Stack B pools from selecting the same row.
  Expired owned assessments are marked `ScoringFailed` with an interruption
  message and a Failure Queue entry, not silently resubmitted. Graceful shutdown
  also records interruption. Queued work resumes automatically after restart.
  Older `Scoring` rows without an owner are not reset automatically: their
  backend outcome must be checked before an operator retries them.
- A timeout or lost connection does not prove AWR stopped processing. Explicit
  retry may repeat remote computation; the passthrough API cannot guarantee
  exactly-once execution. Late results from a lost owner cannot overwrite the
  persisted assessment.
- The limit is **per application instance**, not deployment-wide. Multiple
  instances (or Stack A and Stack B running together) do not share a capacity
  budget. Prompt tests and extraction retain their separate execution paths.
  Keep the existing app running/Always On where required; this is not an
  independent compute service.
- `AWR_MAX_PARALLEL` controls scoring slots; it does **not** control browser
  upload concurrency. Scale-out multiplies the effective scoring concurrency:
  for example, 24 slots on three App Service instances can claim up to 72
  applications. Size the value against the App Service plan, Azure SQL
  connection capacity, and AWR backend capacity rather than using the upload
  batch size. Increase it gradually while monitoring SQL login failures,
  request latency, and Failure Queue growth.

Example acceptance check: with ten slots, upload seven documents and wait until
they are scoring. Upload seven more before the first seven finish. Expect ten
scoring and four queued; each completion or terminal failure admits one more.

This change requires deploying a newly packaged Stack B artifact, including the
additive queue-ownership schema upgrade. Changing only `AWR_MAX_PARALLEL` on
Azure is an App Service configuration update (and restart), not a ZIP rebuild.
The app-only ZIP deployment script does not apply environment settings.

Scope: Stack A scheduling and the platform-mode batch reconciler are unchanged.
Do not run the legacy Stack A scheduler against the same production queue as
this Stack B pool; Stack A does not yet participate in its ownership protocol.

### Stack B large-upload reliability and large-job reads

The legacy `POST /api/jobs/{jobId}/applications/upload` endpoint validates every file before
copying any file into application memory or dispatching scoring. It uses the shared upload
extension-to-MIME allowlist (PDF, Markdown, DOCX, TXT, JPEG, PNG), not the caller's MIME claim.
Unsupported extensions return `400` validation problems, and files larger than 15 MiB
(15,728,640 bytes, matching the legacy browser limit) return `413` problems. The exact limit is
accepted. One invalid file rejects the entire batch. Optional session-upload limits are unchanged.

Optional uploads create all durable item records before transfer, stage the
selected browser bytes before the upload dialog closes, and renew the upload
heartbeat before any reconciliation-prone status read. Heartbeat writes are
independent from concurrent item-version changes. The stale-session lease is
two minutes so short network, scale-out, or database delays do not incorrectly
terminalize live items as `interrupted`. App Service HTTP/2 is enabled by the
Terraform module to avoid starving heartbeat/status requests behind file
transfers.

`GET /api/jobs/{jobId}/applications/summary` returns aggregate application and
candidate-list counts without materializing every application. Job Details
loads that summary and `list=shortlist` initially. It loads `list=longlist`,
`list=review`, or `list=excluded` only when the corresponding tab is selected.
The `review` list contains only applications whose status or final decision is
`NeedsManualReview`. Ordinary AI exclusions remain in Excluded; they may be
opened through a separately labelled **Review decision** action but are not counted
as requiring review.

Failure Queue is backed by durable `FailureQueueItems`, not merely an
application's `ScoringFailed` status. The client preserves the last successful
queue result and shows authentication, transport, or deserialization failures
explicitly instead of presenting a false empty state.

### Live scoring throughput dashboard (Stack B)

The dashboard displays **Applications scored / hour**, counting unique production
applications first scored in the rolling last 60 minutes, plus a bar chart for
the rolling past 24 hours. Both refresh every 10 seconds, independently of the
existing 30-second statistics refresh. Failed refreshes are shown explicitly and
do not replace the last successful chart with invented zero counts.

`GET /api/stats/scoring-throughput` requires authentication and uses the same
job authorization scope as dashboard statistics. Job-list display filters do
not change this overall metric. The response is not cached:

```json
{
  "asOfUtc": "2026-09-17T07:32:07+00:00",
  "scoredLastHour": 7,
  "scoredLast24Hours": 42,
  "hours": [
    { "startUtc": "2026-09-16T07:32:07+00:00", "endUtc": "2026-09-16T08:32:07+00:00", "count": 2 }
  ]
}
```

The example abbreviates `hours`; the actual response always contains 24
consecutive one-hour windows, oldest first, with zeros for empty windows.
Windows are start-inclusive and end-exclusive, ending at server UTC time
rounded down to a whole second. The last bar equals `scoredLastHour`; timestamps
are displayed in the browser's local timezone. Hourly counts are grouped in
the database, rather than fetching documents or individual scoring runs.

The timestamp is `AggregatedResults.CreatedAt`, which both repositories preserve
when an existing result is updated. Each application is counted once at its
first persisted assessment, including assessments requiring manual review.
Prompt tests, unsuccessful attempts, re-aggregation and edits do not add counts.
Re-scoring an existing application does not count it again unless its original
aggregate record was deleted. Deleted applications/jobs no longer contribute.
This uses existing historical data and requires no new table or schema change.
The new dashboard visualization is Stack B only.

## Dynamic Rubric Editor / Extraction Instruction API

### Versioned scoring generation profile

Both stacks now treat scoring-prompt generation instructions and the effective
AWReason scoring profile as versioned production inputs.

- The application queries the HTTP service's authenticated
  `GET /reasoning-models` endpoint and uses its `models`,
  `supportedReasoningEfforts`, `defaultModel`, and
  `defaultReasoningEffort` values to populate prompt-configuration dropdowns.
- Extraction instructions, system/job scoring-generation instructions, and
  final scoring prompts each store the selected model deployment and reasoning
  effort with the immutable prompt version.
- HTTP-service passthrough calls forward those stored values as multipart
  `reasoningModel` and `reasoningEffort` fields. Prompt test runs, approvals,
  and scoring runs snapshot the same values.
- The HTTP service rejects model deployments not returned by
  `GET /reasoning-models`; clients must not invent model identifiers.
- An active job-specific generation instruction overrides the active system
  instruction. If no job override exists, generation uses the active system
  instruction.
- Editing final prompt text creates a new immutable draft version.
- Changing a stored model or reasoning selection creates a new prompt version.
  Operators must run and approve tests for that exact version/profile before
  approving it for production.
- Stack A returns an actionable HTTP `409` when a legacy prompt has no stored
  profile or when approval evidence does not match the prompt profile.
  Production admission checks the specific approved test reference as well as
  the test's execution and approval profiles; unrelated or empty test evidence
  cannot approve a prompt.

The asynchronous platform/queue-worker API is intentionally unchanged.
`AWR_MODEL_ID` and `AWR_REASONING_LEVEL` remain its single configured profile,
and platform submissions continue to use the existing JSON `model` and
`reasoning` fields. A prompt with a different stored profile is rejected before
queue/platform submission; multi-model selection applies only to the
HTTP-service passthrough path.

Stack B's in-process sequential scoring pool is part of the HTTP-service path,
not the asynchronous queue-worker API. Its database claim query therefore
matches each production prompt to its own stored model/reasoning snapshot and
exact approved test-run evidence. It must not filter queued applications
against `AWR_MODEL_ID` or `AWR_REASONING_LEVEL`; doing so leaves valid
multi-model HTTP work permanently queued.

Legacy production prompts created before profile discovery may contain the
sentinel model `passthrough-llm` (or blank profile fields). For HTTP-service
execution only, Stack B resolves those sentinels through `GET /reasoning-models`
and uses the backend's advertised default model and reasoning effort. The
actual resolved values are recorded on each scoring run. Explicit modern
profiles remain strictly validated against the live catalog.

The application cannot detect an AWReason deployment silently remapping an
unchanged deployment identifier to a different model. Use stable deployment
identifiers and verify that the backend honors the pinned
`reasoningModel`/`reasoningEffort` values.

The database rollout is additive: it creates `PromptGenerationInstructions`
and adds profile/provenance columns with defaults to extraction instructions,
scoring-generation instructions, scoring prompts, test runs, and scoring runs.
The previously deployed Stack B build can continue to use the upgraded database
during a rolling deployment, but it does not expose the new dropdowns.

Candidate scores remain numeric and are normalized and displayed to three
decimal places. This permits deterministic ordering when large job populations
contain scores that differ only at the third decimal place.

The `001-dynamic-rubric-editor` feature introduces a protected extraction contract plus a versioned `rubric-v2` job-config payload shared by Stack A and Stack B.

### New persisted concepts

- `ExtractionInstructionVersions`: immutable instruction drafts / active versions with validation and activation metadata.
- `JobSpecExtractions`: persisted extraction records containing the raw response, normalized response, validation findings, instruction version, source metadata, and correlation ID.
- `rubric-v2`: `{ schemaVersion, legacySourceVersionId, categories[], items[] }` envelope stored in `JobConfigVersions.RubricJson`.
- React review surfaces show extraction warnings plus `needs_review` items before a recruiter saves a generated rubric.
- Prompt generation follows the corresponding implementation in `001-sharepoint-bulk-scoring` at `e9d9c6854a3cf77eb349c8980b2e81835c425349`; this supersedes the earlier latest-approved-version behavior. Parity is **between branches within each stack**, not a claim that Stack A and Stack B have identical approval rules.
- **Stack B** uses exactly `Job.CurrentConfigVersionId`. A missing current config, unapproved current rubric, or rubric without categories returns HTTP `409` with `error: "current_rubric_required"`; it never falls back to a historical approved version. Itemized categories use current item text. Effective category/type classification excludes desired items and experience from inferred eligibility gates, including moved/reclassified items. The current gate/desired lists override custom instruction examples; generated and fallback prompts end with calculation/eligibility and output contracts preserving exact counts, categories, weights and arrays. Generation metadata records config ID/version plus the frozen `rubricBinding`.
- **Stack A** uses `job.currentVersion` for generation and prompt creation. Matching SharePoint, it requires nonempty categories but does **not** check approval status (a nonempty current draft is accepted); an empty current draft is rejected even when a historical approved rubric exists. Category descriptions project current item text, while eligibility/desired criteria are read from stored `MustHavesJson`/`DesiredCriteriaJson`, not recomputed on read. The write projections also match SharePoint: criterion/qualification uses edited item text and its description uses `sourceText || text`. Model output retains the candidate-name contract but no longer receives the Entra-only `Approved Rubric (Mandatory)` suffix. Fallback output uses the same current context.
- Entra job-resource authorization, legacy Blazor property-casing support, `hasApprovedRubric` job-detail metadata, and safe partial/empty itemized config-save behavior remain unchanged. The retained UI metadata does not override the generation endpoint's current-version rule. This port does not import unrelated SharePoint scoring-lifecycle changes.

### Stack A / Stack B equivalent endpoints

| HTTP | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/api/admin/extraction-instructions` | List extraction instruction versions |
| GET | `/api/admin/extraction-instructions/:versionId` | Get one version plus protected contract metadata |
| POST | `/api/admin/extraction-instructions` | Create a draft instruction version |
| POST | `/api/admin/extraction-instructions/:versionId/validate` | Run a validation extraction against a sample specification |
| POST | `/api/admin/extraction-instructions/:versionId/activate` | Activate or roll back to a validated version |
| POST | `/api/jobs/extract-spec` | Produce a validated itemized extraction result plus `rubric-v2` |
| POST | `/api/jobs/extract-rubric` | Produce only the `rubric-v2` rubric envelope |
| POST | `/api/jobs/:jobId/rubric/convert` | Preview or confirm conversion of a legacy rubric into `rubric-v2` |
| PUT | `/api/jobs/:jobId/config` | Save a new config version, including `rubric-v2`, extraction IDs, and stale-write protection |

### Extraction response contract

Successful extraction responses now return:

```json
{
  "extractionId": "uuid",
  "instructionVersionId": "uuid",
  "protectedContractVersion": "extraction-rubric-v1",
  "validationStatus": "valid",
  "validationFindings": [],
  "title": "string | null",
  "jobDescription": "string | null",
  "department": "string | null",
  "organization": "string | null",
  "rubric": {
    "schemaVersion": "rubric-v2",
    "legacySourceVersionId": null,
    "categories": [],
    "items": []
  }
}
```

Invalid contract responses return `422` with the same `extractionId`, `instructionVersionId`, and `validationFindings`, but with `validationStatus: "invalid"`.

Legacy conversion preview is explicit: recruiters can review the proposed `rubric-v2` envelope, but Stack A blocks the generic save action until the preview is either confirmed through `/api/jobs/:jobId/rubric/convert` or dismissed.

### Security / audit rules

- Only admins can create, validate, activate, or roll back extraction instructions.
- Audit payloads record safe metadata only: IDs, version numbers, states, and finding codes — never full prompt bodies or raw source documents.
- Stack A extraction-instruction, extraction, config-save, and legacy-conversion failures return typed public errors with `correlationId`; invalid responses use `validation_failed`, concurrent saves use `stale_version`, and historical conversions reject `already_converted`.
- Error responses carry correlation-aware IDs from the hosting stack while internal logs retain the diagnostic detail.

### Stack B extraction failure diagnostics

The `502` returned by `/api/jobs/extract-spec` or `/api/jobs/extract-rubric`
is generated by TalentMatch; it does not mean AWReason returned `502`.
Failures can occur before the extraction POST (for example, saved model-profile
validation), during the HTTP request, or while saving the extraction result.
Successful model discovery alone does not verify those execution steps, and
the absence of a `502` in AWReason logs does not prove no request reached it.

Extraction and extraction-instruction validation failures handled as `502`
are logged under the `JobExtraction` category in the **TalentMatch App Service**
logs, including the original exception and a correlation ID. Match the response
body's `correlationId` or the `X-Correlation-ID` response header to that log entry.
Internal exception details are not returned to the browser. Use the exception
and stack trace to identify the failing stage before investigating the
corresponding AWReason request.

## Bulk scoring from SharePoint / OneDrive

Contract: `specs/001-sharepoint-bulk-scoring/contracts/openapi.yaml`. Stack B implements it in
`dotnet/src/Web.Server/Endpoints/BulkScoringRequestsEndpoints.cs`; Stack A is implemented after the Stack B gate
(`server/` routes and `src/lib/api.ts` methods are pending). Every route needs a signed-in product
user and answers `503 feature_unavailable` while `MICROSOFT365_SOURCE_MODE=off`. Source access is a
separate multi-tenant authorization-code + PKCE connection with delegated Graph read scopes only.
There is no product-token exchange, application-only reader, source allow-list, or fallback
identity. A job the caller cannot read looks like a job that does not exist (`404`).

| HTTP | Endpoint | Auth | Success | Errors | Stack B implementation |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/bulk-scoring-requests/capabilities` | any user | 200 | 503 | `GetBulkScoringCapabilitiesHandler` |
| GET | `/api/bulk-scoring-settings` | global admin | 200 | 403 | `GetBulkScoringSettingsHandler` |
| PUT | `/api/bulk-scoring-settings` | global admin | 200 | 403, 409 `stale_version`, 422 | `UpdateBulkScoringSettingsHandler` |
| POST | `/api/jobs/{jobId}/bulk-scoring-requests/preview` | can change the job | 201 | 401 `authorization_required`, 403 `sharepoint_access_denied` / `sharepoint_folder_not_permitted`, 404, 422 `unsupported_source` / `validation_failed`, 502 `source_unavailable` | `PreviewBulkScoringRequestHandler` |
| POST | `/api/bulk-scoring-requests/{requestId}/discover-more` | preview owner | 200 | 404, 409 `discovery_finished` / `version_conflict`, 410 `draft_expired`, 403, 502 | `DiscoverMoreBulkScoringRequestHandler` |
| GET | `/api/bulk-scoring-requests/{requestId}` | can read the job (previews: owner only) | 200 | 404 | `GetBulkScoringRequestHandler` |
| DELETE | `/api/bulk-scoring-requests/{requestId}` | preview owner | 204 | 404, 409 `invalid_state` | `AbandonBulkScoringRequestDraftHandler` |
| POST | `/api/bulk-scoring-requests/{requestId}/confirm` | preview owner | 201 (200 when repeated) | 401 `authorization_required`, 403, 404, 409 `version_conflict`, 410 `draft_expired`, 422 | `ConfirmBulkScoringRequestHandler` |
| GET | `/api/bulk-scoring-requests/{requestId}/items` | can read the job | 200 (`pageSize` 1-100; `status`, `q` filters) | 404, 422 | `GetBulkScoringItemsHandler` |
| GET | `/api/jobs/{jobId}/bulk-scoring-requests` | can read the job | 200 (previews excluded) | 404 | `ListBulkScoringRequestsHandler` |
| GET | `/api/bulk-scoring-requests/notifications` | any user | 200 (own finished, not yet acknowledged) | - | `ListBulkScoringNotificationsHandler` |
| POST | `/api/bulk-scoring-requests/{requestId}/acknowledge` | request owner | 204 | 404 | `AcknowledgeBulkScoringRequestHandler` |
| GET | `/api/bulk-scoring-requests/{requestId}/items/{itemId}/original` | can read the job | 200 attachment + `nosniff` | 404 | `GetBulkScoringOriginalHandler` |
| POST | `/api/bulk-scoring-requests/{requestId}/cancel` | can change the job | 202 | 403, 404, 409 `version_conflict` / `invalid_state` | `CancelBulkScoringRequestHandler` |
| POST | `/api/bulk-scoring-requests/{requestId}/retry-failed` | can change the job | 201 | 401 `authorization_required`, 403 `sharepoint_access_denied`, 404, 409 `invalid_state`, 422 `validation_failed` | `RetryFailedBulkScoringRequestItemsHandler` |

Error body: `{ "code", "message", "correlationId", "errors"? }`. Stable codes: `validation_failed`, `unsupported_source`,
`sharepoint_access_denied`, `sharepoint_folder_not_permitted`, `authorization_required`, `draft_expired`, `version_conflict`,
`stale_version`, `invalid_state`, `discovery_finished`, `source_unavailable`, `feature_unavailable`, `not_found`, `forbidden`.
Per-file reason codes are listed in the contract (`ReasonCode`). The file size limit and the files-per-request limit are System
Configuration settings, never environment variables.

Production duplicate checks in Stack B consider only applications without a `TestRunId`, across
legacy upload, optional parallel upload, and bulk source import. Prompt-test documents do not count
as production imports: tests use the original without production conversion and remain separate
from production results. A later production import creates its own application, applies the
selected conversion setting, and leaves the test document and score unchanged. Genuine production
and request-local duplicates are still skipped unless duplicates are allowed. Previously completed
bulk requests are not rewritten; start a new import after rollout to score files previously skipped
only because they appeared in prompt tests.

### Bulk scoring timing and metrics (Stack B)

Each file's work is timed in phases, so you can see where the time goes. Records carry identifiers and codes only, never file names.

| Phase | What it covers |
| --- | --- |
| `download` | Reading the file from SharePoint or OneDrive |
| `source_pdf` | SharePoint's own Word/Markdown-to-PDF conversion (only for those file types when converting) |
| `rasterize` | The local conversion to an image-based PDF; the time covers both passes when the output had to be redone smaller |

- **Logs** (`traces`): one line per phase, `bulk item phase completed …`, with `Phase`, `Kind` (`pdf`, `word`, `markdown`, `text`, `image`, `other`), `Outcome` (`ok`, `failed`, or `rejected` for a conversion that was not admitted), `DurationMs`, and the request and item identifiers. `rasterize` also carries `Pages`, `OutputBytes`, `Dpi` and `SteppedDown`. The existing `bulk item handed_off …` line keeps the whole-file `DurationMs`.
- **Metrics** (`customMetrics`, meter `TalentMatch.BulkScoring`): `bulk.item.phase.duration` (ms, dimensions `phase`, `kind`, `outcome`), `bulk.rasterize.output.bytes`, `bulk.rasterize.stepdowns`, plus the existing `bulk.item.duration`, `bulk.items`, `bulk.item.retries`, `bulk.converted.pages` and `bulk.requests.completed`. They are exported to Application Insights only when the host has `APPLICATIONINSIGHTS_CONNECTION_STRING`; the identity named in `APPLICATIONINSIGHTS_AUTHENTICATION_STRING` needs *Monitoring Metrics Publisher* on the resource (the App Service setup already grants it). Metrics appear about two to three minutes after they are recorded, and a metric row summarizes a one-minute window (`valueCount`, `valueSum`, `valueMin`, `valueMax`).

Average and worst time per phase:

```kusto
customMetrics
| where name == 'bulk.item.phase.duration'
| extend Phase = tostring(customDimensions.phase), Kind = tostring(customDimensions.kind), Outcome = tostring(customDimensions.outcome)
| summarize Files = sum(valueCount), AvgMs = sum(valueSum) / sum(valueCount), MinMs = min(valueMin), MaxMs = max(valueMax) by Phase, Kind, Outcome
| order by Phase asc, Kind asc
```

Individual files (slowest conversions first):

```kusto
traces
| where message startswith 'bulk item phase completed rasterize'
| extend Ms = tolong(customDimensions.DurationMs), Pages = toint(customDimensions.Pages), Kind = tostring(customDimensions.Kind),
         SteppedDown = tostring(customDimensions.SteppedDown), RequestId = tostring(customDimensions.RequestId)
| top 50 by Ms desc
```

## Technology Stack

- **React 19** with TypeScript
- **Tailwind CSS** with custom design system
- **Shadcn UI** components (v4)
- **Framer Motion** for animations
- **Phosphor Icons** for iconography
- **Space Grotesk & JetBrains Mono** fonts

## Architecture

### Simulated API Layer

The application currently uses a **simulated API layer** (`src/lib/api.ts`) that mimics backend responses. This allows for rapid frontend development and testing without requiring a live backend.

All API calls are centralized in `src/lib/api.ts` and return properly typed data matching the backend schema.

### Replacing Simulated APIs with Real Endpoints

To connect to your Azure backend, modify `src/lib/api.ts`:

#### 1. Create API Client Configuration

```typescript
// src/lib/api-client.ts
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'https://your-api.azure.com/api'

export async function apiRequest<T>(
  endpoint: string,
  accessToken: string,
  options?: RequestInit
): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${endpoint}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${accessToken}`,
      ...options?.headers,
    },
  })

  if (!response.ok) {
    throw new Error(`API Error: ${response.statusText}`)
  }

  return response.json()
}

```

Pass a short-lived access token returned by MSAL's in-memory token acquisition flow. Do not
persist access tokens in `localStorage` or `sessionStorage`.

#### 2. Update API Methods

Replace the mock implementations in `src/lib/api.ts`:

```typescript
// Before (Simulated)
export const mockAPI = {
  async getJobs(): Promise<Job[]> {
    await delay(400)
    return generateMockJobs()
  },
  // ... other methods
}

// After (Real API)
export const api = {
  async getJobs(): Promise<Job[]> {
    return apiRequest<Job[]>('/jobs')
  },
  
  async getJob(jobId: string): Promise<Job | null> {
    return apiRequest<Job>(`/jobs/${jobId}`)
  },
  
  async createJob(data: CreateJobRequest): Promise<Job> {
    return apiRequest<Job>('/jobs', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  },
  
  async getApplications(jobId: string, filters?: ApplicationFilters): Promise<Application[]> {
    const params = new URLSearchParams(filters as any)
    return apiRequest<Application[]>(`/jobs/${jobId}/applications?${params}`)
  },
  
  async uploadApplications(jobId: string, files: File[]): Promise<{ applicationIds: string[] }> {
    const formData = new FormData()
    files.forEach(file => formData.append('files', file))
    
    return apiRequest<{ applicationIds: string[] }>(`/jobs/${jobId}/applications/upload`, {
      method: 'POST',
      body: formData,
      headers: {}, // Let browser set multipart/form-data boundary
    })
  },
  
  // ... implement remaining methods
}
```

#### 3. Update Component Imports

Update all components to use the new API:

```typescript
// Before
import { mockAPI } from '@/lib/api'

// After
import { api } from '@/lib/api'
```

### API Endpoints Mapping

| Frontend Method | HTTP Method | Backend Endpoint | Description |
|----------------|-------------|------------------|-------------|
| `getSystemStats()` | GET | `/stats` | System-wide statistics |
| `getJobs()` | GET | `/jobs` | List all jobs |
| `getJob(jobId)` | GET | `/jobs/:jobId` | Get job details |
| `createJob(data)` | POST | `/jobs` | Create new job |
| `getApplications(jobId, filters)` | GET | `/jobs/:jobId/applications` | Get applications with filters |
| `getApplication(applicationId)` | GET | `/applications/:applicationId` | Get application details |
| `getScoringRuns(applicationId)` | GET | `/applications/:applicationId/runs` | Get all scoring runs |
| `getAggregatedResult(applicationId)` | GET | `/applications/:applicationId/result` | Get final aggregated result |
| `getExtractionArtifact(applicationId)` | GET | `/applications/:applicationId/extraction` | Get extracted markdown |
| `uploadApplications(jobId, files)` | POST | `/jobs/:jobId/applications/upload` | Upload application documents |
| `getDLQItems()` | GET | `/dlq` | Get dead letter queue items |
| `retryDLQItem(itemId)` | POST | `/dlq/:itemId/retry` | Retry failed item |
| `getAuditEvents(filters)` | GET | `/audit` | Get audit trail events |

### Environment Variables

Create a `.env` file in the project root:

```bash
VITE_API_BASE_URL=https://your-api.azure.com/api
```

Authentication is selected by `APP_AUTH_MODE` (`simple` or `entra`). In Entra mode both stacks read
the same shared block:

```bash
APP_AUTH_MODE=entra
AZURE_TENANT_ID=<tenant-guid>
ENTRA_API_APP_CLIENT_ID=<protected-api-app-client-id>
ENTRA_API_IDENTIFIER_URI=api://<protected-api-app-client-id>
ENTRA_API_SCOPE=access_as_user
ENTRA_STACK_A_CLIENT_ID=<node-react-spa-client-id>
ENTRA_STACK_B_CLIENT_ID=<blazor-spa-client-id>
ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID=<selected-system-group-object-id>
# Legacy individual is used only when the group selection is blank:
ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID=
```

### Cross-Stack Authentication

Stack A (Node/Express + React) and Stack B (ASP.NET Core + Blazor WebAssembly) are separate public
SPA clients in front of one protected API registration. They share behaviour, not code:

| Concern | Stack A | Stack B | Shared contract |
| --- | --- | --- | --- |
| Sign-in | `@azure/msal-browser` + `@azure/msal-react` | `Microsoft.Authentication.WebAssembly.Msal` | Authorization code + PKCE, no client secret |
| Token validation | `jose` remote JWKS | `Microsoft.Identity.Web` | Same issuer, audience, `scp`, and `azp` checks |
| Client allow-list | `ENTRA_STACK_A_CLIENT_ID`, `ENTRA_STACK_B_CLIENT_ID` | same | `azp` must be a registered SPA client |
| Freshness | 15-minute maximum token age; ≤5-minute directory evidence | same | Non-sliding directory expiry from collection start; token renewal is not membership proof |
| Authorization state | `/api/auth/me` | `/api/auth/me` | Committed generation + current server Graph proof + scoped SQL state; never token roles alone |
| Public configuration | `GET /api/auth/config` | `GET /api/auth/config` | No secrets returned |

Both stacks expose identical route shapes so a client can move between them without changing calls.

#### Current authority metadata and candidate isolation

`GET /api/auth/me` returns `globalRole` (`admin` or null), committed
`administrationMode` (`group`/`individual`), `authorityVersion`,
`authorizationVersion`, memberships with named departments and explicit defaults,
effective `authorizations`, `tokenIssuedAt` and `refreshRequiredAt`. The latter
is bounded by token freshness and directory expiry. `adminEntitlement` is null
or `{ source, evaluatedAt, validUntil }`; its source is `system_group` or
`legacy_individual`. Effective `assignmentSource` values are `group`, `delegated`,
`bootstrap`, `system_group`; the last is computed global Admin with null scope,
**not** a persisted personal assignment. Clients refresh at expiry/on denial and
use metadata for visibility only; servers authorize every operation.

`POST /api/auth/admin-transition/verify` is the narrow token-authenticated
candidate exception, not ordinary authorization middleware bypass for other
routes. Its only request keys are `transitionId` and positive `candidateVersion`.
The pending transition determines mode/principal. Current mode-specific evidence,
local enablement, required context and candidate binding are server-validated.
An individual candidate requires the exact selected enabled workforce user,
direct enabled Admin binding and `admin` claim plus valid candidate bootstrap;
membership in a prior group is irrelevant. Failure never selects another mode.

Success is **201**, with `receiptId`, `transitionId`, `candidateVersion`,
`memberObjectId`, `stack`, `runtimeVersion`, `capabilityInventoryVersion`,
`verifiedAt`, `expiresAt`, `productionAuthorityGranted=false`, `correlationId`.
This is application-only proof: no caller-supplied capability/SQL success
booleans, no SQL proof, no production authority. A separate fresh self-SQL proof
and all included stack receipts are required before fenced CAS. Normal
post-CAS `/auth/me` readbacks prove the committed generation; candidate receipts
cannot replace them.

The versioned **admin-capabilities-v1** inventory has 20 entries: settings,
extraction, prompt-generation, job-prompts, reasoning-models, access-management,
simple-users, organizations, jobs, applications, uploads, analytics, stats,
audit, dlq-operations, llm-proxy, shell-destinations, navigation-audit,
bulk-scoring-operations, source-connections. Absent stack-specific surfaces are
explicitly asserted absent, not counted as successful endpoints. Entra
simple-users/password surfaces remain absent; source-connections still require
independent delegated M365 consent. See the exact per-stack inventory and
persisted-host comparisons in the
[local validation checkpoint](specs/001-entra-login-authorization/checklists/implementation-validation.md).

Local parity covers 20 retained + 24 amendment scenarios through both real HTTP
hosts over isolated SQLite. Those are not live SQL Server/Entra tests. Navigation
has 42 .NET + 22 isolated browser tests in its latest bounded selection, including
182 route/viewport observations and measured 250px release in 23.1–126.9ms.
Batch totals overlap; do not sum them as unique global coverage. Thirty-two live
operator-fixture browser checks remain incomplete; T128 full validation is next.

### Access Management Endpoints (Entra mode)

| HTTP | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/access-management/users` | Search and page identities within the actor's scope |
| GET | `/api/access-management/users/:objectId` | Inspect one identity's memberships and assignments |
| PUT | `/api/access-management/users/:objectId/organizations/:organizationId` | Grant or update organization access with an explicit default department |
| DELETE | `/api/access-management/users/:objectId/organizations/:organizationId/role-assignments/:assignmentId` | Revoke a single role assignment |

Mutations take `?expectedVersion=<n>` and fail with `version_conflict` when the stored authorization
version has moved on.

### Organization Endpoints (Entra mode)

| HTTP | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/organizations` | List organizations visible to the actor |
| POST | `/api/organizations` | Create an organization |
| POST | `/api/organizations/:organizationId/departments` | Create a department |
| POST | `/api/organizations/:organizationId/memberships` | Create or update a membership and its explicit default department |
| POST | `/api/organizations/:organizationId/role-assignments` | Create a scoped role assignment |
| DELETE | `/api/organizations/:organizationId/role-assignments/:assignmentId` | Remove a scoped role assignment |

### Canonical Error Mapping

Every authorization failure in both stacks returns the same JSON body and an `X-Correlation-ID`
header:

```json
{ "error": "assignment_missing", "message": "No active application access is assigned to this identity.", "correlationId": "..." }
```

| Code | Status | Meaning |
| --- | --- | --- |
| `auth_required` | 401 | No usable token |
| `invalid_token` | 401 | Token failed validation |
| `wrong_tenant` | 401 | Token from another tenant |
| `invalid_audience` | 401 | Token not issued for the TalentMatch API |
| `unauthorized_client` | 401 | `azp` is not a registered SPA client |
| `token_stale` | 401 | Token older than 15 minutes |
| `role_missing` | 403 | No supported application role |
| `role_conflict` | 403 | Roles or assignment shape cannot be reconciled |
| `assignment_missing` | 403 | No active application access |
| `assignment_revoked` | 403 | Assignment exists but is inactive |
| `scope_unmapped` | 403 | Group mapping has no active application scope |
| `membership_missing` | 403 | No active organization or department membership |
| `identity_disabled` | 403 | Application identity disabled |
| `admin_configuration_invalid` | 403 | Committed administration configuration is unavailable/invalid |
| `admin_group_invalid` | 403 | Selected group fails composition/eligibility validation |
| `group_evidence_unavailable` | 403 | Complete current directory evidence cannot be established |
| `administration_transition_conflict` | 409 | Candidate, fence or committed generation changed; reconcile |
| `invalid_navigation_action` | 400 | Unsupported shell audit action |
| `navigation_audit_unavailable` | 503 | Shell audit failed; state/preference unchanged |
| `forbidden` | 403 | Operation not permitted for this actor |
| `invalid_scope` | 400 | Request payload or scope is invalid |
| `invalid_job_scope` | 400 | Job organization and department are not a valid pair |
| `not_found` | 404 | Resource does not exist within the actor's scope |
| `version_conflict` | 409 | Optimistic concurrency check failed |
| `conflict` | 409 | Change conflicts with current state |
| `service_unavailable` | 503 | Dependency temporarily unavailable |
| `persistence_unavailable` | 503 | Store temporarily unavailable |
| `audit_unavailable` | 503 | Audit write failed; the operation was not applied |
| `internal_error` | 500 | Unexpected failure, details withheld |

Response bodies never contain tokens, credentials, secrets, stack traces, or exception text.

## Project Structure

```
src/
├── components/
│   ├── ui/                      # Shadcn components (pre-installed)
│   ├── ApplicationDetail.tsx    # Application drill-down sheet
│   ├── ApplicationsTable.tsx    # Sortable applications table
│   ├── CreateJobDialog.tsx      # Job creation form
│   ├── DashboardView.tsx        # Main dashboard
│   ├── JobCard.tsx              # Job summary card
│   ├── JobDetailView.tsx        # Job detail with tabs
│   ├── PipelineVisualizer.tsx   # Multi-stage pipeline status
│   ├── StatCard.tsx             # Metric display card
│   ├── StatusBadge.tsx          # Status indicator
│   └── UploadApplicationsDialog.tsx # Bulk file upload
├── lib/
│   ├── api.ts                   # API layer (currently simulated)
│   └── utils.ts                 # Utility functions
├── types/
│   └── index.ts                 # TypeScript type definitions
├── App.tsx                      # Main application component
└── index.css                    # Theme and global styles
```

## Type System

All data types are defined in `src/types/index.ts` and align with the backend schema:

- `Job`, `JobConfigVersion`, `JobStats`
- `Application`, `ApplicationDocument`, `ApplicationStatus`
- `ScoringRun`, `AggregatedResult`, `ExtractionArtifact`
- `MustHave`, `RubricCategory`, `EvidenceCitation`
- `ProcessingEvent`, `DLQItem`, `SystemStats`

These types ensure type safety across the application and make API integration seamless.

## Running the Application

```bash
# Install dependencies
npm install

# Start development server
npm run dev

# Build for production
npm run build

# Preview production build
npm run preview
```

## Design System

### Colors

- **Primary (Deep Navy)**: `oklch(0.25 0.05 250)` - Authority and trust
- **Accent (Electric Blue)**: `oklch(0.60 0.18 240)` - Active states and CTAs
- **Success (Emerald)**: `oklch(0.65 0.15 160)` - Completed processing
- **Destructive (Warm Amber)**: `oklch(0.70 0.15 60)` - Warnings and failures

### Typography

- **Primary**: Space Grotesk (UI, labels, content)
- **Data**: JetBrains Mono (scores, metrics, timestamps)

### Motion

- State transitions: 150ms ease-out
- Card animations: 200ms with stagger
- Progress indicators: 500ms smooth transitions
- Modals/sheets: 250ms slide animations

## Real-Time Updates

The dashboard and job detail views automatically refresh every 10 seconds to show live processing status. When connecting to real APIs, consider:

1. **WebSocket Integration**: For true real-time updates
2. **Server-Sent Events (SSE)**: For one-way server-to-client updates
3. **Polling Optimization**: Adjust refresh intervals based on processing activity

## Error Handling

The application uses:

- **Toast notifications** (via Sonner) for user feedback
- **Try-catch blocks** around all async operations
- **Loading states** for async UI components
- **Fallback UI** for missing data

When integrating real APIs, enhance error handling:

```typescript
try {
  const data = await api.getSomething()
  // Success handling
} catch (error) {
  if (error.status === 401) {
    // Redirect to login
  } else if (error.status === 403) {
    toast.error('You do not have permission to perform this action')
  } else {
    toast.error('An unexpected error occurred')
    // Log to monitoring service
  }
}
```

## Security Considerations

When deploying:

1. **Never expose secrets** in environment variables prefixed with `VITE_` (they're bundled in the client)
2. **Implement CSRF protection** for state-changing operations
3. **Validate file uploads** on both client and server
4. **Use HTTPS** for all API communication
5. **Restrict credentialed CORS** with `CORS_ALLOWED_ORIGINS` (comma- or semicolon-separated
   HTTP(S) origins); leave it empty for same-origin hosting

## Next Steps

1. **Authentication**: Integrate Azure AD with MSAL
2. **API Integration**: Replace simulated API with real endpoints
3. **WebSocket/SSE**: Add real-time processing updates
4. **Export Features**: Add CSV/Excel export for candidate lists
5. **Advanced Filtering**: Implement complex filter UI with saved filters
6. **Audit Viewer**: Create dedicated audit trail browser for compliance
7. **Admin Panel**: Add configuration UI for system-wide settings

## Support

For questions or issues, refer to the PRD.md for detailed feature specifications and requirements.
