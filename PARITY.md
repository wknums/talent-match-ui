# Cross-Stack Parity Dashboard

**Purpose**: Track implementation parity between Stack A (Node.js/Express + React/TypeScript) and Stack B (.NET Blazor WASM / Clean Architecture) across all features.  
**Last Updated**: November 7, 2026 (Entra amendment; other snapshots retain their historical scope)
**Constitution**: v1.1.1 — "New features SHOULD be planned for both Stack A and Stack B."

---

## Overview

**Sequential scoring update (2026-09-16):** Stack B now fills a shared
`AWR_MAX_PARALLEL`-sized document pool from SQL independently of upload boundaries.
Stack A retains its existing per-request scheduling; this behavior is not yet
cross-stack parity. Platform-mode scheduling is unchanged. See
[continuous sequential scoring](INTEGRATION.md#stack-b-continuous-sequential-scoring)
for scope, recovery, and capacity limitations.

**Throughput dashboard (2026-09-17):** Stack B adds a scoped rolling-hour count
and a 24-hour chart refreshed every 10 seconds, using first aggregate-result
timestamps. Stack A's existing throughput card has not been converted to this
new metric; the visualization and time-window semantics are not yet at parity.

| Feature | Stack B (.NET) | Stack A (React/Express) | Parity Status | Checklist |
| ------- | ------------- | ---------------------- | ------------- | --------- |
| 001 — Entra Login / Group Administration | Locally verified persisted-host authority/candidate/scoped flows | Same shared cases through actual Express host | 🔶 Local parity verified; full T128 validation and separately approved T129 live gates pending | [implementation-validation.md](specs/001-entra-login-authorization/checklists/implementation-validation.md) |
| 001 — Dynamic Rubric Editor | ✅ Implemented + targeted tests | ✅ Implemented + targeted tests | 🔶 Feature parity verified; repo-wide Stack A full test suite still blocked by unrelated failures and env-backed E2E prerequisites | [parity.md](specs/001-dynamic-rubric-editor/checklists/parity.md) |
| 001 — Talent Matching Platform | 🔶 Mostly complete | ✅ Complete | 🔶 Re-review required | [parity.md](specs/001-talent-matching-platform/checklists/parity.md) |
| 002 — Edit User Departments | ✅ Implemented | ✅ Complete | 🔶 Re-review required | [parity.md](specs/002-edit-user-departments/checklists/parity.md) |
| 003 — Delete Jobs + Enhanced Cards | ✅ Implemented | ✅ Implemented | 🔶 Re-review required | [parity.md](specs/003-delete-jobs-enhanced-cards/checklists/parity.md) |
| 005 — Recruiter Analytics | ✅ Complete | ✅ Implemented | 🔶 Re-review required | No parity checklist yet |
| 001 — SharePoint / OneDrive Bulk Scoring | 🔶 Implemented; B-GATE pending (spikes S3/S4/S5 open) | ⬜ Not started (follows B-GATE) | 🔶 Rows below; shared fixtures in `tests/fixtures/bulk-scoring-requests/` | [parity rows](#001--sharepoint--onedrive-bulk-scoring) |

### Legend

- ✅ **Verified** — Both stacks implement equivalent behavior; all parity checks pass
- 🔶 **In Progress** — One or both stacks have incomplete work; parity not yet verifiable
- ⬜ **Not Assessed** — No parity checklist exists yet, or implementation exists but has not been parity-verified
- ❌ **Diverged** — Known behavioral differences between stacks requiring resolution

---

## Feature Details

### 001 — Entra Login / Group Administration

- **Current evidence**: `npm run test:auth-parity` passed three .NET comparison
  assertions over **20 retained + 24 amendment cases in both real HTTP hosts over
  isolated SQLite**, plus 40 retained mode observations. No missing/skipped case
  or one-stack generation mismatch is accepted. See the checkpoint's exact
  commands and full field/outcome matrix; these are not live SQL Server tests.
- `/auth/me` agrees on identity, memberships/defaults, effective scoped/source
  tuples, `globalRole`, `administrationMode`, `authorityVersion`,
  `authorizationVersion`, `adminEntitlement` source/expiry and refresh bounds.
  Computed `system_group` is not a personal SQL assignment; retained
  `group`/`delegated`/`bootstrap` sources remain distinct.
- Candidate verification agrees on **201 application-only receipt**,
  `productionAuthorityGranted=false`, strict two-key request, selected
  mode/principal/current evidence, expiry/runtime/inventory and immutable audit.
  It does not prove SQL or authorize ordinary routes. Explicit individual
  rollback may verify outside the previous group; no automatic fallback exists.
- Full `admin-capabilities-v1` inventory covers 20 IDs, including global settings,
  jobs, scopes, operational and UI gates. Stack-specific absent surfaces,
  Entra password denial and independent M365 source consent are explicit
  outcomes, not fabricated parity. Exact inventory is in the checkpoint and
  [integration contract](INTEGRATION.md#current-authority-metadata-and-candidate-isolation).
- Latest navigation batch: **42 .NET + 22 isolated Playwright tests**, 182
  route/viewport observations, actual 250px release in **23.1–126.9ms**.
  Browser fixtures do not sign in to Entra; actual zoom/assistive-technology and
  32 operator-fixture browser checks remain incomplete.
- **Not certified**: full post-change build/test gate T128, live consent/deployment,
  interactive member acceptance, SQL Server engine and whole-client compilation.
  T129 is approval/network/consent gated; T130–T131 cannot pass before it.
  Historical batch totals overlap and must not be summed as unique coverage.

### 001 — Dynamic Rubric Editor

- **Status**: 🔶 **Feature work is parity-complete; remaining blockers are outside the feature or environment-backed**
- **Stack B**: Shared instruction lifecycle, contract-safe extraction, `rubric-v2` persistence, legacy conversion preview/confirm, diagnostics, authorization parity, and Blazor editor affordances are implemented and covered by targeted application/infrastructure/web tests plus a full `dotnet test`.
- **Stack A**: Shared extraction contract, persisted extraction diagnostics, instruction lifecycle routes/UI, correlated stale-write errors, explicit legacy-conversion confirmation, and React itemized rubric editing helpers are implemented and covered by targeted unit/integration tests plus a production build.
- **Known remaining parity gap**: environment-backed Playwright checks require `E2E_STACK_B_BASE_URL`, `E2E_STACK_B_AUTH_STATE`, and job-spec fixtures. The authored E2E specs currently skip cleanly when those prerequisites are absent, so live cross-stack runtime parity is not yet fully re-executed.
- **Known repository-wide Stack A blocker**: `npm test` still fails outside this feature (234 passed, 7 skipped, 3 failed, 3 worker-start errors) because `tests/integration/azure-context.test.ts` expects a temp-file command log that is never created in this environment, and the existing jsdom suites (`entra-auth-ui`, `entra-access-management-ui`, `organization-admin-ui`) hit an `ERR_REQUIRE_ESM` worker-start failure in `html-encoding-sniffer`.
- **Validation snapshot**:
  - `dotnet test` targeted feature suites: 52/52 passed
  - `npm test` targeted feature suites: 25/25 passed
  - `dotnet test dotnet/TalentMatch.slnx`: 311/311 passed
  - `npm run build`: passed (with Vite Node 20.12.2 recommendation warning)
  - Playwright targeted feature specs: implemented, 10 skipped without required auth/base-URL fixtures

### 001 — Talent Matching Platform

- **Status**: 🔶 **Near parity, but not fully verified**
- **Stack B**: Core auth, dashboard, job, rubric extraction, prompt, analytics, and manual-review flows are present. The main remaining parity blocker is still password-reset request listing: [UsersEndpoints.cs](dotnet/src/Web.Server/Endpoints/UsersEndpoints.cs) exposes request-create and resolve actions, but `GET /api/users/reset-requests` still returns an empty placeholder list, so the admin approval workflow is not parity-complete end-to-end.
- **Stack A**: Core platform flows remain implemented end-to-end, including reset-request listing and resolution in [users.ts](server/routes/users.ts), rubric extraction in [jobs.ts](server/routes/jobs.ts), and manual review in [ManualReviewView.tsx](src/components/ManualReviewView.tsx).
- **Parity Checklist**: [Checklist file exists](specs/001-talent-matching-platform/checklists/parity.md)
  - Current checklist summary is 57/59, not 58/59.
  - The open item is still the recruiter reset-request approval workflow on Stack B.
  - US3 Job Creation & Extraction: 8/8 ✅
  - US3a Prompt Management: 7/7 ✅
  - US4 Application Upload: 4/4 ✅
  - US5 Scoring Pipeline: 6/6 ✅
  - US6 Ranked Lists & Detail: 4/4 ✅
  - US7 Manual Review: 4/4 ✅
  - US8 Monitoring & Pipeline: 5/5 ✅
  - Authorization & Security: 4/4 ✅
- **Important Note**: The linked checklist is directionally correct, but its prior summary/commentary overstated Stack B user-management parity. Treat this feature as needing re-verification rather than fully verified.
- **Critical Note**: The `tasks.md` still marks the original feature work as unchecked, but the actual implementation state is far ahead of the task file.

### 001 — SharePoint / OneDrive Bulk Scoring

- **Status**: 🔶 Stack B implemented and tested; Stack A not started. The contract is `specs/001-sharepoint-bulk-scoring/contracts/openapi.yaml`; both stacks must prove each row against the **shared fixtures** in `tests/fixtures/bulk-scoring-requests/` (`contract-fixtures.json`, `graph-tree.json`, `files/`). A row is parity-verified only when both stacks' tests read the same fixture.
- **Stack B**: see [BulkScoringRequestsEndpoints.cs](dotnet/src/Web.Server/Endpoints/BulkScoringRequestsEndpoints.cs), `dotnet/src/Application/BulkScoringRequests/`, and `dotnet/src/Infrastructure/{SharePoint,Rasterization,HostedServices}`.

| Area | Parity definition | Shared fixture | Stack B | Stack A |
| --- | --- | --- | --- | --- |
| Raster parity | Same output contract: an image-only PDF with the page count and order of the source, at 150 DPI / JPEG quality 80 by default, failing (never falling back to the original) when it cannot convert or exceeds the size limit. The two stacks may use different libraries; they need not be byte-identical | `files/pdf-1page.pdf`, `pdf-2page.pdf`, `corrupt.pdf`, `encrypted.pdf`, `cv.docx`, `cv.md` | ✅ `PdfiumRasterizer` | ⬜ |
| TXT exemption | TXT is eligible, never converted, scored as the original, nothing retained | `files/cv.txt`, `contract-fixtures.json` → `eligibility` | ✅ | ⬜ |
| Eligibility and exclusion tallies | Same included/excluded split and the same four exclusion categories; excluded entries are counted, never named | `graph-tree.json`, `contract-fixtures.json` → `eligibility`, `exclusionCategories` | ✅ | ⬜ |
| Discovery steps | Resumable steps (default 1,000 eligible files), signed re-list tallies, `more_available` / `limit_reached` / `complete` | `graph-tree.json`, `contract-fixtures.json` → `defaults`, `discoveryStatuses` | ✅ | ⬜ |
| State machine | Identical request, item and authorization transitions | `contract-fixtures.json` → `requestTransitions`, `itemTransitions`, `authorizationTransitions` | ✅ | ⬜ |
| Reason codes | Same wire names, including `authorization_lapsed` | `contract-fixtures.json` → `reasonCodes` | ✅ | ⬜ |
| Retryable table | Same retryable reasons; `source_missing` / `access_denied` only when they resolve again; scoring-stage failures never | `contract-fixtures.json` → `retryableReasons`, `retryableOnlyWhenResolved`, `notRetryableReasons` | ✅ | ⬜ |
| Fingerprint standard | SHA-256 of the original bytes; the candidate-set lookup also matches the pre-change base64 hash | `files/*` (hashes asserted in each stack's tests) | ✅ `ContentFingerprint`, `DuplicateFingerprintTests` | ⬜ |
| Settings | Admin-only "maximum files per bulk scoring request"; versioned, audited, snapshotted per request | `contract-fixtures.json` → `settingsValidation`, `defaults` | ✅ | ⬜ |
| Blob deletion | Deleting a job removes the request rows, the `bulk/{requestId}/` blobs and the authorization rows; audit entries stay | none (fake blob store in each stack) | ✅ `BulkRetentionTests` | ⬜ |
| Schema | Five additive tables including `BulkRequestAuthorizations`; no change to existing tables | migration tests | ✅ `AddBulkScoring` | ⬜ |
| Source kinds and link classification | SharePoint and OneDrive for Business folder links only; personal and unknown links rejected | `contract-fixtures.json` → `linkClassification`, `sourceKinds` | ✅ `SourceLinkClassifier` | ⬜ |
| Authorization lifecycle and owning stack | Per-request encrypted authorization, lapse handling, discard on completion; a same-tenant request is processed only by the stack that owns it (`OwningStack`) | `contract-fixtures.json` → `authorizationStates`, `authorizationStatuses`, `accessModels` | ✅ mock store; Key Vault store pending (T041A) | ⬜ |
| Observability | Audit entry per hand-off/terminal item state, request completion and authorization created/lapsed/discarded; actor `system` for the worker | none | ✅ `BulkTelemetry` | ⬜ |

### 002 — Edit User Departments

- **Status**: 🔶 **Code looks parity-complete, but the checklist needs to be rerun**
- **Stack B**: The missing pieces called out in the old dashboard are now present. [UsersEndpoints.cs](dotnet/src/Web.Server/Endpoints/UsersEndpoints.cs) exposes `PUT /api/users/{userId}`, and [UserManagement.razor](dotnet/src/Web.Client/Components/UserManagement.razor) includes a pre-populated edit modal, multi-department tag editing, self-role-change lock, inline save/cancel flow, and department badge rendering in the grid.
- **Stack A**: The equivalent backend and dialog flow remain implemented in [users.ts](server/routes/users.ts) and [UserManagementDialog.tsx](src/components/UserManagementDialog.tsx), including comma validation, department tag editing, and self-role preservation.
- **Parity Checklist**: [Checklist file exists](specs/002-edit-user-departments/checklists/parity.md)
  - The note at the bottom of the checklist is now consistent with the code: Stack B appears implemented.
  - The checklist items are still unchecked, so this feature should be treated as "ready for re-verification" rather than formally verified.

### 003 — Delete Jobs + Enhanced Cards

- **Status**: 🔶 **Both stacks are implemented; parity verification now has a smaller follow-up surface**
- **Stack B**: The full flow is present end-to-end. [JobsEndpoints.cs](dotnet/src/Web.Server/Endpoints/JobsEndpoints.cs) exposes `DELETE /api/jobs/{jobId}` behind `AdminOnly`; [Dashboard.razor](dotnet/src/Web.Client/Pages/Dashboard.razor) and [JobDetail.razor](dotnet/src/Web.Client/Pages/JobDetail.razor) both show admin-only delete actions with a confirmation dialog; and [GetJobSummariesQuery.cs](dotnet/src/Application/Jobs/Queries/GetJobSummariesQuery.cs) supplies `CreatedByName`, `TotalApplications`, and `CompletedApplications` for enriched cards.
- **Stack A**: The previously missing pieces are now present. [jobs.ts](server/routes/jobs.ts) enriches `GET /api/jobs` with `createdByName` and exposes `DELETE /api/jobs/:jobId`; [job-repo.ts](server/storage/repos/job-repo.ts) performs transactional deletion with cleanup for non-cascaded rows; [DeleteJobDialog.tsx](src/components/DeleteJobDialog.tsx), [DashboardView.tsx](src/components/DashboardView.tsx), [JobCard.tsx](src/components/JobCard.tsx), and [JobDetailView.tsx](src/components/JobDetailView.tsx) now provide admin-only delete actions, confirmation dialogs, creator attribution, creation dates, and completion status rendering.
- **Parity Checklist**: [Checklist file exists](specs/003-delete-jobs-enhanced-cards/checklists/parity.md)
  - The checklist now reflects implementation on both stacks.
  - 31/33 items are code-verified.
  - Remaining open items are: explicit large-application-count runtime validation, and Stack A response-shape alignment for `GET /api/jobs` application counts.

### 005 — Recruiter Analytics

- **Status**: 🔶 **Both stacks are implemented; parity now needs a real verification pass**
- **Stack B**: Analytics remains complete from API to UI, including [AnalyticsEndpoints.cs](dotnet/src/Web.Server/Endpoints/AnalyticsEndpoints.cs), the query handlers under [Application/Analytics](dotnet/src/Application/Analytics), the navigation button in [Dashboard.razor](dotnet/src/Web.Client/Pages/Dashboard.razor), and the page in [Analytics.razor](dotnet/src/Web.Client/Pages/Analytics.razor).
- **Stack A**: The old recruiter-ownership bug is no longer current. [jobs.ts](server/routes/jobs.ts) now stores `createdBy` as `req.user?.userId`, and [analytics.ts](server/services/analytics.ts) resolves recruiter ownership by exact user ID first, then falls back to username and finally to a single-user department heuristic. The UI is wired through [AnalyticsView.tsx](src/components/AnalyticsView.tsx) and [api-real.ts](src/lib/api-real.ts).
- **Parity Checklist**: No parity checklist has been generated yet for this feature. The next step is verification, not bug-fixing.

---

## Cross-Cutting Observations

- **Feature 002 has overtaken the dashboard**: The previous claim that Stack B lacked the endpoint and UI is now stale; the remaining work is checklist verification.
- **Feature 003 has overtaken the dashboard**: Stack A now has the delete flow and enhanced cards; the remaining work is parity verification plus a smaller response-contract cleanup on `GET /api/jobs`.
- **Feature 005 has overtaken the dashboard**: The previously documented Stack A recruiter-ownership mismatch is fixed in the current code path.
- **Manual review and rubric upload are present in both stacks**: Stack A uses [ManualReviewView.tsx](src/components/ManualReviewView.tsx) and [UploadRubricDialog.tsx](src/components/UploadRubricDialog.tsx); Stack B uses [ManualReview.razor](dotnet/src/Web.Client/Pages/ManualReview.razor), `ExtractRubricAsync()` in [ApiClient.cs](dotnet/src/Web.Client/Services/ApiClient.cs), and rubric upload in [CreateJobDialog.razor](dotnet/src/Web.Client/Components/CreateJobDialog.razor). This should not be treated as a one-stack-only divergence.
- **Shared local development storage is now closer than before**: Both stacks target the shared SQLite path in local development, so the parity dashboard no longer needs to treat local storage shape as the main cross-stack blocker.

---

## Non-Parity-Scoped Specs

### 004 — Edit Job UI for Stack B

- **Scope**: Stack B-only parity catch-up feature.
- **Current State**: All tasks T001–T019 are complete in [tasks.md](specs/004-edit-job-stack-b/tasks.md).
- **Why not in the parity table**: This feature exists to bring Stack B up to behavior Stack A already had; it is not tracked as a standalone cross-stack checklist feature.

### 006 — Selective Azure Deployment

- **Scope**: Deployment and infrastructure planning feature, not an application-surface parity feature.
- **Current State**: Planning artifacts now exist through [spec.md](specs/006-selective-azure-deploy/spec.md), [plan.md](specs/006-selective-azure-deploy/plan.md), [research.md](specs/006-selective-azure-deploy/research.md), [data-model.md](specs/006-selective-azure-deploy/data-model.md), and [tasks.md](specs/006-selective-azure-deploy/tasks.md). No parity checklist is tracked because this is still infrastructure-scope work.
- **Parity relevance**: This may later need deployment-scope parity guidance, but it is not currently tracked in the cross-stack feature dashboard.

---

## Priority Actions

1. **Feature 001 — Finish Stack B reset-request listing**: `GET /api/users/reset-requests` still returns a placeholder empty list, which is the clearest remaining blocker to feature 001 parity.
2. **Feature 003 — Align Stack A `GET /api/jobs` response shape**: Stack A now implements the feature, but still returns application counts under `stats` instead of the top-level fields described by the feature contract.
3. **Feature 002 — Rerun the parity checklist**: The code now appears implemented in both stacks, but the checklist has not been re-walked item by item.
4. **Feature 005 — Generate and run a parity checklist**: Both stacks now expose analytics endpoints and views; this feature needs verification rather than more speculative dashboard notes.
5. **Reconcile stale checklist/task metadata**: Features 001, 002, and 003 still have checklist/task commentary that lags the actual implementation state.

---

## Process

### When to Update This Dashboard

- After completing a parity checklist verification round
- After finishing all Stack A or Stack B tasks for a feature
- After running `/speckit.checklist` to generate a new parity checklist
- When a known divergence is identified between stacks

### How to Create a Parity Checklist

1. Run `/speckit.checklist` with focus on "cross-stack parity" for the target feature
2. Save output to `specs/<feature>/checklists/parity.md`
3. Update this dashboard's Overview table with the new checklist link and counts
4. Verify items as both stacks complete implementation

### Handling Divergences

- If a parity check fails, add an inline note to the checklist item explaining the divergence
- Mark the feature as ❌ **Diverged** in the Overview table
- Create a follow-up task or spec to resolve the divergence
- Once resolved, re-verify and update status to ✅ **Verified**
