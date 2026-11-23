-- ============================================================
-- TalentMatch Unified Database Schema
-- Single database shared by Stack A (Node/Express) and Stack B (.NET Blazor)
-- All tables live under the [talentmatch] schema in Azure SQL.
-- ============================================================

-- Schema preamble — create the talentmatch schema if it does not exist
IF NOT EXISTS (SELECT * FROM sys.schemas WHERE name = 'talentmatch')
    EXEC('CREATE SCHEMA [talentmatch]')

-- 1. USERS
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'Users' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].Users (
    Id              NVARCHAR(36)    NOT NULL PRIMARY KEY,
    Username        NVARCHAR(100)   NOT NULL,
    Role            NVARCHAR(20)    NOT NULL,
    FullName        NVARCHAR(200)   NOT NULL DEFAULT '',
    Email           NVARCHAR(320)   NOT NULL DEFAULT '',
    Department      NVARCHAR(100)   NOT NULL DEFAULT '',
    PasswordHash    NVARCHAR(128)   NULL,
    CreatedAt       DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    LastLogin       DATETIME2       NULL,
    PasswordResetRequired BIT       NOT NULL DEFAULT 0,
    AuthenticationProvider NVARCHAR(20) NOT NULL DEFAULT 'simple',
    EntraTenantId   NVARCHAR(36)    NULL,
    EntraObjectId   NVARCHAR(36)    NULL,
    IsActive        BIT             NOT NULL DEFAULT 1,
    AuthorizationVersion INT        NOT NULL DEFAULT 0,
    CONSTRAINT CK_Users_IdentityProvider CHECK (
        (AuthenticationProvider = 'simple' AND PasswordHash IS NOT NULL AND EntraTenantId IS NULL AND EntraObjectId IS NULL)
        OR (AuthenticationProvider = 'entra' AND PasswordHash IS NULL AND EntraTenantId IS NOT NULL AND EntraObjectId IS NOT NULL AND PasswordResetRequired = 0)
    )
);

IF EXISTS (
    SELECT * FROM sys.indexes
    WHERE object_id = OBJECT_ID('[talentmatch].Users')
      AND name = 'UX_Users_Username'
      AND (has_filter = 0 OR filter_definition NOT LIKE '%AuthenticationProvider%simple%')
)
    DROP INDEX UX_Users_Username ON [talentmatch].Users;
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE object_id = OBJECT_ID('[talentmatch].Users') AND name = 'UX_Users_Username')
    CREATE UNIQUE INDEX UX_Users_Username ON [talentmatch].Users (Username) WHERE AuthenticationProvider = 'simple';
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_Users_EntraIdentity')
    CREATE UNIQUE INDEX UX_Users_EntraIdentity ON [talentmatch].Users (EntraTenantId, EntraObjectId) WHERE AuthenticationProvider = 'entra';

-- 2. PASSWORD RESET REQUESTS
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'PasswordResetRequests' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].PasswordResetRequests (
    Id              NVARCHAR(36)    NOT NULL PRIMARY KEY,
    UserId          NVARCHAR(36)    NOT NULL,
    Username        NVARCHAR(100)   NOT NULL,
    FullName        NVARCHAR(200)   NOT NULL DEFAULT '',
    Reason          NVARCHAR(1000)  NOT NULL DEFAULT '',
    Status          NVARCHAR(20)    NOT NULL DEFAULT 'pending',
    RequestedAt     DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    CreatedAt       DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    ResolvedAt      DATETIME2       NULL,
    ResolvedBy      NVARCHAR(100)   NULL
);

IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_PasswordResetRequests_Status')
    CREATE INDEX IX_PasswordResetRequests_Status ON [talentmatch].PasswordResetRequests (Status);

-- 3. JOBS
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'Jobs' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].Jobs (
    Id                      NVARCHAR(36)    NOT NULL PRIMARY KEY,
    JobCode                 NVARCHAR(50)    NOT NULL DEFAULT '',
    Title                   NVARCHAR(200)   NOT NULL,
    Department              NVARCHAR(100)   NOT NULL,
    Organisation            NVARCHAR(200)   NOT NULL DEFAULT '',
    PostingDate             DATETIME2       NOT NULL,
    Status                  NVARCHAR(20)    NOT NULL DEFAULT 'Active',
    JobDescription          NVARCHAR(MAX)   NULL,
    CurrentConfigVersionId  NVARCHAR(36)    NULL,
    CreatedBy               NVARCHAR(100)   NULL,
    CreatedAt               DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedAt               DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    SpecDocumentId          NVARCHAR(36)    NULL,
    RubricDocumentId        NVARCHAR(36)    NULL,
    OrganizationId          NVARCHAR(36)    NULL,
    DepartmentId            NVARCHAR(36)    NULL
);

IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_Jobs_Department')
    CREATE INDEX IX_Jobs_Department ON [talentmatch].Jobs (Department);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_Jobs_CreatedBy')
    CREATE INDEX IX_Jobs_CreatedBy ON [talentmatch].Jobs (CreatedBy);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_Jobs_Organization_Department')
    CREATE INDEX IX_Jobs_Organization_Department ON [talentmatch].Jobs (OrganizationId, DepartmentId);

-- 4. JOB CONFIG VERSIONS
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'JobConfigVersions' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].JobConfigVersions (
    Id                      NVARCHAR(36)    NOT NULL PRIMARY KEY,
    JobId                   NVARCHAR(36)    NOT NULL REFERENCES [talentmatch].Jobs(Id) ON DELETE CASCADE,
    VersionNumber           INT             NOT NULL DEFAULT 1,
    RubricJson             NVARCHAR(MAX)   NOT NULL DEFAULT '[]',
    MustHavesJson           NVARCHAR(MAX)   NOT NULL DEFAULT '[]',
    DesiredCriteriaJson     NVARCHAR(MAX)   NOT NULL DEFAULT '[]',
    RunsPerApplication      INT             NOT NULL DEFAULT 3,
    AggregationStrategy     NVARCHAR(20)    NOT NULL DEFAULT 'median',
    LonglistThreshold       FLOAT           NOT NULL DEFAULT 70,
    ShortlistThreshold      FLOAT           NOT NULL DEFAULT 85,
    VarianceThreshold       FLOAT           NOT NULL DEFAULT 15,
    RubricApprovalStatus    NVARCHAR(20)    NOT NULL DEFAULT 'draft',
    RubricSource            NVARCHAR(20)    NOT NULL DEFAULT 'manual',
    RawExtractionResponse   NVARCHAR(MAX)   NULL,
    ExtractionId            NVARCHAR(36)    NULL,
    ExtractionInstructionVersionId NVARCHAR(36) NULL,
    CreatedAt               DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME()
);

IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_JobConfigVersions_JobId')
    CREATE INDEX IX_JobConfigVersions_JobId ON [talentmatch].JobConfigVersions (JobId);

-- 4B. EXTRACTION INSTRUCTION VERSIONS
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'ExtractionInstructionVersions' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].ExtractionInstructionVersions (
    Id                      NVARCHAR(36)    NOT NULL PRIMARY KEY,
    VersionNumber           INT             NOT NULL,
    InstructionText         NVARCHAR(MAX)   NOT NULL,
    ModelId                 NVARCHAR(100)   NOT NULL DEFAULT '',
    ReasoningLevel          NVARCHAR(30)    NOT NULL DEFAULT '',
    ProtectedContractVersion NVARCHAR(50)   NOT NULL,
    Status                  NVARCHAR(20)    NOT NULL DEFAULT 'draft',
    ChangeNote              NVARCHAR(1000)  NULL,
    ValidationStatus        NVARCHAR(20)    NOT NULL DEFAULT 'unvalidated',
    ValidationFindingsJson  NVARCHAR(MAX)   NOT NULL DEFAULT '[]',
    ValidatedAt             DATETIME2       NULL,
    ValidatedBy             NVARCHAR(100)   NULL,
    CreatedAt               DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    CreatedBy               NVARCHAR(100)   NOT NULL DEFAULT '',
    ActivatedAt             DATETIME2       NULL,
    ActivatedBy             NVARCHAR(100)   NULL,
    ConcurrencyVersion      INT             NOT NULL DEFAULT 1,
    CONSTRAINT CK_ExtractionInstructionVersions_Status CHECK (Status IN ('draft', 'active', 'retired')),
    CONSTRAINT CK_ExtractionInstructionVersions_ValidationStatus CHECK (ValidationStatus IN ('unvalidated', 'valid', 'invalid'))
);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_ExtractionInstructionVersions_VersionNumber')
    CREATE UNIQUE INDEX UX_ExtractionInstructionVersions_VersionNumber ON [talentmatch].ExtractionInstructionVersions (VersionNumber);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_ExtractionInstructionVersions_Active')
    CREATE UNIQUE INDEX UX_ExtractionInstructionVersions_Active ON [talentmatch].ExtractionInstructionVersions (Status) WHERE Status = 'active';
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_ExtractionInstructionVersions_Status_VersionNumber')
    CREATE INDEX IX_ExtractionInstructionVersions_Status_VersionNumber ON [talentmatch].ExtractionInstructionVersions (Status, VersionNumber DESC);

-- 4C. JOB SPEC EXTRACTIONS
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'JobSpecExtractions' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].JobSpecExtractions (
    Id                      NVARCHAR(36)    NOT NULL PRIMARY KEY,
    Purpose                 NVARCHAR(40)    NOT NULL,
    InstructionVersionId    NVARCHAR(36)    NOT NULL REFERENCES [talentmatch].ExtractionInstructionVersions(Id) ON DELETE NO ACTION,
    ProtectedContractVersion NVARCHAR(50)   NOT NULL,
    SourceFileName          NVARCHAR(500)   NOT NULL,
    SourceMimeType          NVARCHAR(200)   NOT NULL,
    SourceSha256            NVARCHAR(64)    NOT NULL,
    RawResponse             NVARCHAR(MAX)   NOT NULL,
    NormalizedResponseJson  NVARCHAR(MAX)   NULL,
    ValidationStatus        NVARCHAR(20)    NOT NULL,
    ValidationFindingsJson  NVARCHAR(MAX)   NOT NULL DEFAULT '[]',
    JobId                   NVARCHAR(36)    NULL REFERENCES [talentmatch].Jobs(Id) ON DELETE NO ACTION,
    JobConfigVersionId      NVARCHAR(36)    NULL,
    CreatedAt               DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    CreatedBy               NVARCHAR(100)   NOT NULL DEFAULT '',
    CompletedAt             DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    CorrelationId           NVARCHAR(36)    NOT NULL,
    CONSTRAINT CK_JobSpecExtractions_Purpose CHECK (Purpose IN ('job_creation', 'instruction_validation')),
    CONSTRAINT CK_JobSpecExtractions_ValidationStatus CHECK (ValidationStatus IN ('valid', 'invalid'))
);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_JobSpecExtractions_InstructionVersionId_CreatedAt')
    CREATE INDEX IX_JobSpecExtractions_InstructionVersionId_CreatedAt ON [talentmatch].JobSpecExtractions (InstructionVersionId, CreatedAt DESC);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_JobSpecExtractions_JobId_CreatedAt')
    CREATE INDEX IX_JobSpecExtractions_JobId_CreatedAt ON [talentmatch].JobSpecExtractions (JobId, CreatedAt DESC);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_JobSpecExtractions_JobConfigVersionId')
    CREATE INDEX IX_JobSpecExtractions_JobConfigVersionId ON [talentmatch].JobSpecExtractions (JobConfigVersionId);

-- 5. APPLICATIONS
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'Applications' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].Applications (
    Id              NVARCHAR(36)    NOT NULL PRIMARY KEY,
    JobId           NVARCHAR(36)    NOT NULL REFERENCES [talentmatch].Jobs(Id) ON DELETE CASCADE,
    CandidateRef    NVARCHAR(100)   NOT NULL DEFAULT '',
    CandidateName          NVARCHAR(200)   NULL,
    CandidateEmail  NVARCHAR(320)   NULL,
    Status          NVARCHAR(30)    NOT NULL DEFAULT 'Queued',
    FinalScore      FLOAT           NULL,
    FinalDecision   NVARCHAR(30)    NULL,
    Variance        FLOAT           NULL,
    Flagged         BIT             NOT NULL DEFAULT 0,
    CreatedAt       DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedAt       DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    TestRunId       NVARCHAR(36)    NULL,
    LastError       NVARCHAR(MAX)   NULL,
    ScoringOwner    NVARCHAR(128)   NULL,
    ScoringLeaseUntil DATETIME2     NULL
);

IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_Applications_JobId')
    CREATE INDEX IX_Applications_JobId ON [talentmatch].Applications (JobId);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_Applications_TestRunId')
    CREATE INDEX IX_Applications_TestRunId ON [talentmatch].Applications (TestRunId) WHERE TestRunId IS NOT NULL;
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_Applications_JobId_Status')
    CREATE INDEX IX_Applications_JobId_Status ON [talentmatch].Applications (JobId, Status);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_Applications_Status_TestRunId_CreatedAt' AND object_id = OBJECT_ID('talentmatch.Applications'))
    CREATE INDEX IX_Applications_Status_TestRunId_CreatedAt ON [talentmatch].Applications (Status, TestRunId, CreatedAt);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_Applications_Status_ScoringLeaseUntil' AND object_id = OBJECT_ID('talentmatch.Applications'))
    CREATE INDEX IX_Applications_Status_ScoringLeaseUntil ON [talentmatch].Applications (Status, ScoringLeaseUntil);

-- 6. APPLICATION DOCUMENTS (metadata only; blobs in Azure Blob Storage or DocumentBlobs table)
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'ApplicationDocuments' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].ApplicationDocuments (
    Id              NVARCHAR(36)    NOT NULL PRIMARY KEY,
    ApplicationId   NVARCHAR(36)    NOT NULL REFERENCES [talentmatch].Applications(Id) ON DELETE CASCADE,
    FileName        NVARCHAR(500)   NOT NULL DEFAULT '',
    MimeType        NVARCHAR(100)   NOT NULL DEFAULT '',
    SizeBytes       BIGINT          NOT NULL DEFAULT 0,
    Fingerprint     NVARCHAR(64)    NOT NULL DEFAULT '',
    BlobUri         NVARCHAR(1024)  NULL,
    ContentSha256   NVARCHAR(64)    NULL,
    UploadedAt      DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME()
);

IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_ApplicationDocuments_ApplicationId')
    CREATE INDEX IX_ApplicationDocuments_ApplicationId ON [talentmatch].ApplicationDocuments (ApplicationId);

-- 7. DOCUMENT BLOBS (raw file content - interim until Azure Blob Storage integration)
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'DocumentBlobs' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].DocumentBlobs (
    DocumentId      NVARCHAR(36)    NOT NULL PRIMARY KEY REFERENCES [talentmatch].ApplicationDocuments(Id) ON DELETE CASCADE,
    Content         NVARCHAR(MAX)   NOT NULL
);

-- 8. EXTRACTION ARTIFACTS (1:1 with Application)
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'ExtractionArtifacts' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].ExtractionArtifacts (
    Id              NVARCHAR(36)    NOT NULL PRIMARY KEY,
    ApplicationId   NVARCHAR(36)    NOT NULL REFERENCES [talentmatch].Applications(Id) ON DELETE CASCADE,
    Markdown        NVARCHAR(MAX)   NOT NULL DEFAULT '',
    ToolVersion     NVARCHAR(50)    NOT NULL DEFAULT '',
    Confidence      FLOAT           NOT NULL DEFAULT 0,
    ExtractedAt     DATETIME2       NULL,
    Status          NVARCHAR(20)    NOT NULL DEFAULT 'pending',
    CreatedAt       DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME()
);

IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_ExtractionArtifacts_ApplicationId')
    CREATE UNIQUE INDEX UX_ExtractionArtifacts_ApplicationId ON [talentmatch].ExtractionArtifacts (ApplicationId);

-- 9. SCORING RUNS (N per application)
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'ScoringRuns' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].ScoringRuns (
    Id                      NVARCHAR(36)    NOT NULL PRIMARY KEY,
    ApplicationId           NVARCHAR(36)    NOT NULL REFERENCES [talentmatch].Applications(Id) ON DELETE CASCADE,
    VersionId               NVARCHAR(36)    NOT NULL DEFAULT '',
    RunIndex                INT             NOT NULL,
    ModelDeploymentId       NVARCHAR(100)   NOT NULL DEFAULT '',
    ReasoningLevel          NVARCHAR(30)    NOT NULL DEFAULT '',
    PromptVersionId         NVARCHAR(36)    NOT NULL DEFAULT '',
    OverallScore            FLOAT           NOT NULL,
    SubScoresJson           NVARCHAR(MAX)   NOT NULL DEFAULT '{}',
    MustHaveResultJson      NVARCHAR(MAX)   NOT NULL DEFAULT '{}',
    EvidenceCitationsJson   NVARCHAR(MAX)   NOT NULL DEFAULT '[]',
    Rationale               NVARCHAR(MAX)   NOT NULL DEFAULT '',
    ImprovementRecsJson     NVARCHAR(MAX)   NOT NULL DEFAULT '[]',
    CreatedAt               DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    DurationMs              INT             NOT NULL DEFAULT 0,
    TokenUsageJson          NVARCHAR(MAX)   NULL,
    Status                  NVARCHAR(20)    NOT NULL DEFAULT 'Success',
    RawResponseText         NVARCHAR(MAX)   NULL,
    RawParsedResponseJson   NVARCHAR(MAX)   NULL,
    ParserWarningsJson      NVARCHAR(MAX)   NULL,
    ParserConfidence        FLOAT           NULL
);

IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_ScoringRuns_ApplicationId')
    CREATE INDEX IX_ScoringRuns_ApplicationId ON [talentmatch].ScoringRuns (ApplicationId);

-- 10. AGGREGATED RESULTS (1:1 with Application)
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'AggregatedResults' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].AggregatedResults (
    Id                          NVARCHAR(36)    NOT NULL PRIMARY KEY,
    ApplicationId               NVARCHAR(36)    NOT NULL REFERENCES [talentmatch].Applications(Id) ON DELETE CASCADE,
    VersionId                   NVARCHAR(36)    NOT NULL DEFAULT '',
    FinalScore                  FLOAT           NOT NULL,
    FinalSubScoresJson          NVARCHAR(MAX)   NOT NULL DEFAULT '{}',
    Confidence                  FLOAT           NOT NULL,
    Variance                    FLOAT           NOT NULL,
    FinalDecision               NVARCHAR(30)    NOT NULL,
    RationaleText               NVARCHAR(MAX)   NOT NULL DEFAULT '',
    RecommendationsText         NVARCHAR(MAX)   NOT NULL DEFAULT '',
    AllRunsJson                 NVARCHAR(MAX)   NOT NULL DEFAULT '[]',
    CreatedAt                   DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME()
);

IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_AggregatedResults_ApplicationId')
    CREATE UNIQUE INDEX UX_AggregatedResults_ApplicationId ON [talentmatch].AggregatedResults (ApplicationId);

-- 11. MANUAL REVIEWS (1:1 with Application)
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'ManualReviews' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].ManualReviews (
    Id                  NVARCHAR(36)    NOT NULL PRIMARY KEY,
    ApplicationId       NVARCHAR(36)    NOT NULL REFERENCES [talentmatch].Applications(Id) ON DELETE CASCADE,
    JobId               NVARCHAR(36)    NOT NULL DEFAULT '',
    RubricScoresJson    NVARCHAR(MAX)   NOT NULL DEFAULT '{}',
    OverallComment      NVARCHAR(MAX)   NOT NULL DEFAULT '',
    AdjustedFinalScore  FLOAT           NULL,
    AuditTrailJson      NVARCHAR(MAX)   NOT NULL DEFAULT '[]',
    HumanEdited         BIT             NOT NULL DEFAULT 0,
    CreatedAt           DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedAt           DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    LastModifiedBy      NVARCHAR(100)   NOT NULL DEFAULT ''
);

IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_ManualReviews_ApplicationId')
    CREATE UNIQUE INDEX UX_ManualReviews_ApplicationId ON [talentmatch].ManualReviews (ApplicationId);

-- 12. SCORING PROMPTS
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'ScoringPrompts' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].ScoringPrompts (
    Id                      NVARCHAR(36)    NOT NULL PRIMARY KEY,
    JobId                   NVARCHAR(36)    NOT NULL REFERENCES [talentmatch].Jobs(Id) ON DELETE CASCADE,
    VersionNumber           INT             NOT NULL,
    PromptText              NVARCHAR(MAX)   NOT NULL,
    Status                  NVARCHAR(30)    NOT NULL DEFAULT 'draft',
    CreatedAt               DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    LastModifiedAt          DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    Author                  NVARCHAR(100)   NOT NULL,
    Rating                  INT             NULL,
    Comments                NVARCHAR(MAX)   NULL,
    Source                  NVARCHAR(20)    NOT NULL DEFAULT 'manual',
    GenerationMetadataJson  NVARCHAR(MAX)   NULL,
    GenerationInstructionVersionId NVARCHAR(36) NULL,
    ModelId                 NVARCHAR(100)   NOT NULL DEFAULT '',
    ReasoningLevel          NVARCHAR(30)    NOT NULL DEFAULT '',
    ApprovedModelId         NVARCHAR(100)   NULL,
    ApprovedReasoningLevel  NVARCHAR(30)    NULL,
    ApprovedTestRunId       NVARCHAR(36)    NULL
);

IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_ScoringPrompts_JobId_Status')
    CREATE INDEX IX_ScoringPrompts_JobId_Status ON [talentmatch].ScoringPrompts (JobId, Status);

-- 13. PROMPT TEST RUNS
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'PromptTestRuns' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].PromptTestRuns (
    Id                  NVARCHAR(36)    NOT NULL PRIMARY KEY,
    JobId               NVARCHAR(36)    NOT NULL REFERENCES [talentmatch].Jobs(Id),
    PromptId            NVARCHAR(36)    NOT NULL REFERENCES [talentmatch].ScoringPrompts(Id) ON DELETE CASCADE,
    Status              NVARCHAR(30)    NOT NULL DEFAULT 'pending_scoring',
    ApplicationIdsJson  NVARCHAR(MAX)   NOT NULL DEFAULT '[]',
    CreatedAt           DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    CompletedAt         DATETIME2       NULL,
    ReviewedBy          NVARCHAR(36)    NULL,
    ReviewNotes         NVARCHAR(MAX)   NULL,
    ModelId             NVARCHAR(100)   NOT NULL DEFAULT '',
    ReasoningLevel      NVARCHAR(30)    NOT NULL DEFAULT '',
    ApprovedModelId     NVARCHAR(100)   NULL,
    ApprovedReasoningLevel NVARCHAR(30) NULL
);

IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_PromptTestRuns_PromptId')
    CREATE INDEX IX_PromptTestRuns_PromptId ON [talentmatch].PromptTestRuns (PromptId);

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'PromptGenerationInstructions' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].PromptGenerationInstructions (
    Id              NVARCHAR(36)    NOT NULL PRIMARY KEY,
    JobId           NVARCHAR(36)    NULL,
    VersionNumber   INT             NOT NULL,
    InstructionText NVARCHAR(MAX)   NOT NULL,
    ModelId         NVARCHAR(100)   NOT NULL DEFAULT '',
    ReasoningLevel  NVARCHAR(30)    NOT NULL DEFAULT '',
    Status          NVARCHAR(20)    NOT NULL DEFAULT 'draft',
    ChangeNote      NVARCHAR(MAX)   NULL,
    CreatedAt       DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    CreatedBy       NVARCHAR(100)   NOT NULL,
    ActivatedAt     DATETIME2       NULL,
    ActivatedBy     NVARCHAR(100)   NULL
);

IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_PromptGenerationInstructions_Scope_Version')
    CREATE UNIQUE INDEX UX_PromptGenerationInstructions_Scope_Version
        ON [talentmatch].PromptGenerationInstructions (JobId, VersionNumber);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_PromptGenerationInstructions_Scope_Status')
    CREATE INDEX IX_PromptGenerationInstructions_Scope_Status
        ON [talentmatch].PromptGenerationInstructions (JobId, Status);

-- 14. FAILURE QUEUE (DLQ)
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'FailureQueueItems' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].FailureQueueItems (
    Id              NVARCHAR(36)    NOT NULL PRIMARY KEY,
    ApplicationId   NVARCHAR(36)    NOT NULL DEFAULT '',
    JobId           NVARCHAR(36)    NOT NULL DEFAULT '',
    EntityType      NVARCHAR(50)    NOT NULL DEFAULT 'Application',
    EntityId        NVARCHAR(36)    NOT NULL DEFAULT '',
    FailureType     NVARCHAR(50)    NOT NULL DEFAULT '',
    FailureReason   NVARCHAR(MAX)   NOT NULL DEFAULT '',
    AttemptCount    INT             NOT NULL DEFAULT 0,
    RetryCount      INT             NOT NULL DEFAULT 0,
    FirstFailedAt   DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    LastAttemptedAt DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    CreatedAt       DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedAt       DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    CanRetry        BIT             NOT NULL DEFAULT 1,
    Notes           NVARCHAR(MAX)   NULL
);

-- 15. PROCESSING EVENTS (audit ledger)
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'ProcessingEvents' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].ProcessingEvents (
    Id              NVARCHAR(36)    NOT NULL PRIMARY KEY,
    Actor           NVARCHAR(100)   NOT NULL DEFAULT '',
    Action          NVARCHAR(100)   NOT NULL DEFAULT '',
    EntityType      NVARCHAR(50)    NOT NULL DEFAULT '',
    EntityId        NVARCHAR(36)    NOT NULL DEFAULT '',
    DetailsJson     NVARCHAR(MAX)   NOT NULL DEFAULT '{}',
    Timestamp       DATETIME2       NOT NULL DEFAULT SYSUTCDATETIME(),
    CorrelationId   NVARCHAR(36)    NOT NULL
);

IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_ProcessingEvents_Timestamp')
    CREATE INDEX IX_ProcessingEvents_Timestamp ON [talentmatch].ProcessingEvents (Timestamp DESC);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_ProcessingEvents_EntityType_Action')
    CREATE INDEX IX_ProcessingEvents_EntityType_Action ON [talentmatch].ProcessingEvents (EntityType, Action);

-- 16. SCORING BATCHES (platform-mode submissions; see specs/008-platform-mode-shift/platform-contract.md)
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'ScoringBatches' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].ScoringBatches (
    BatchId             NVARCHAR(36)     NOT NULL PRIMARY KEY,
    JobId               NVARCHAR(36)     NOT NULL,
    PromptVersionId     NVARCHAR(36)     NOT NULL,
    ApplicationIdsJson  NVARCHAR(MAX)    NOT NULL,
    RunCount            INT              NOT NULL DEFAULT 1,
    Status              NVARCHAR(20)     NOT NULL DEFAULT 'pending',
    SubmissionId        NVARCHAR(128)    NULL,
    PollUrl             NVARCHAR(512)    NULL,
    Attempt             INT              NOT NULL DEFAULT 0,
    SubmittedAt         DATETIME2        NULL,
    LastPolledAt        DATETIME2        NULL,
    NextPollAt          DATETIME2        NOT NULL DEFAULT SYSUTCDATETIME(),
    LastError           NVARCHAR(MAX)    NULL,
    LeaseOwner          NVARCHAR(128)    NULL,
    LeasedUntil         DATETIME2        NULL,
    ResultJson          NVARCHAR(MAX)    NULL,
    CancelRequested     BIT              NOT NULL DEFAULT 0,
    CreatedAt           DATETIME2        NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedAt           DATETIME2        NOT NULL DEFAULT SYSUTCDATETIME()
);

IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_ScoringBatches_JobId')
    CREATE INDEX IX_ScoringBatches_JobId ON [talentmatch].ScoringBatches (JobId);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_ScoringBatches_Status_NextPollAt')
    CREATE INDEX IX_ScoringBatches_Status_NextPollAt ON [talentmatch].ScoringBatches (Status, NextPollAt);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_ScoringBatches_SubmissionId')
    CREATE UNIQUE INDEX UX_ScoringBatches_SubmissionId ON [talentmatch].ScoringBatches (SubmissionId) WHERE SubmissionId IS NOT NULL;

-- 17. SCORING JOB PROGRESS (job-level rollup, one row per job in platform mode)
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'ScoringJobProgress' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].ScoringJobProgress (
    JobId             NVARCHAR(36)   NOT NULL PRIMARY KEY,
    TotalApps         INT            NOT NULL DEFAULT 0,
    BatchesPending    INT            NOT NULL DEFAULT 0,
    BatchesSubmitted  INT            NOT NULL DEFAULT 0,
    BatchesCompleted  INT            NOT NULL DEFAULT 0,
    BatchesFailed     INT            NOT NULL DEFAULT 0,
    AppsCompleted     INT            NOT NULL DEFAULT 0,
    AppsFailed        INT            NOT NULL DEFAULT 0,
    CancelRequested   BIT            NOT NULL DEFAULT 0,
    StartedAt         DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedAt         DATETIME2      NOT NULL DEFAULT SYSUTCDATETIME()
);

-- 18. NORMALIZED ORGANIZATION AUTHORIZATION
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'Organizations' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].Organizations (
    Id NVARCHAR(36) NOT NULL PRIMARY KEY,
    Name NVARCHAR(200) NOT NULL,
    Status NVARCHAR(20) NOT NULL DEFAULT 'active',
    CreatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedBy NVARCHAR(100) NOT NULL,
    CONSTRAINT CK_Organizations_Status CHECK (Status IN ('active', 'retired'))
);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_Organizations_ActiveName')
    CREATE UNIQUE INDEX UX_Organizations_ActiveName ON [talentmatch].Organizations (Name) WHERE Status = 'active';

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'Departments' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].Departments (
    Id NVARCHAR(36) NOT NULL PRIMARY KEY,
    OrganizationId NVARCHAR(36) NOT NULL REFERENCES [talentmatch].Organizations(Id),
    Name NVARCHAR(100) NOT NULL,
    Status NVARCHAR(20) NOT NULL DEFAULT 'active',
    CreatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedBy NVARCHAR(100) NOT NULL,
    CONSTRAINT UQ_Departments_Id_Organization UNIQUE (Id, OrganizationId),
    CONSTRAINT CK_Departments_Status CHECK (Status IN ('active', 'retired'))
);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_Departments_ActiveOrganizationName')
    CREATE UNIQUE INDEX UX_Departments_ActiveOrganizationName ON [talentmatch].Departments (OrganizationId, Name) WHERE Status = 'active';

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'OrganizationMemberships' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].OrganizationMemberships (
    Id NVARCHAR(36) NOT NULL PRIMARY KEY,
    UserId NVARCHAR(36) NOT NULL REFERENCES [talentmatch].Users(Id),
    OrganizationId NVARCHAR(36) NOT NULL REFERENCES [talentmatch].Organizations(Id),
    DefaultDepartmentMembershipId NVARCHAR(36) NULL,
    Status NVARCHAR(20) NOT NULL DEFAULT 'active',
    EffectiveAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    RevokedAt DATETIME2 NULL,
    UpdatedBy NVARCHAR(100) NOT NULL,
    CONSTRAINT CK_OrganizationMemberships_Status CHECK ((Status = 'active' AND RevokedAt IS NULL AND DefaultDepartmentMembershipId IS NOT NULL) OR (Status = 'revoked' AND RevokedAt IS NOT NULL))
);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_OrganizationMemberships_ActiveUserOrganization')
    CREATE UNIQUE INDEX UX_OrganizationMemberships_ActiveUserOrganization ON [talentmatch].OrganizationMemberships (UserId, OrganizationId) WHERE Status = 'active';

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'DepartmentMemberships' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].DepartmentMemberships (
    Id NVARCHAR(36) NOT NULL PRIMARY KEY,
    UserId NVARCHAR(36) NOT NULL REFERENCES [talentmatch].Users(Id),
    OrganizationId NVARCHAR(36) NOT NULL,
    DepartmentId NVARCHAR(36) NOT NULL,
    Status NVARCHAR(20) NOT NULL DEFAULT 'active',
    EffectiveAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    RevokedAt DATETIME2 NULL,
    UpdatedBy NVARCHAR(100) NOT NULL,
    CONSTRAINT UQ_DepartmentMemberships_Id_User_Organization UNIQUE (Id, UserId, OrganizationId),
    CONSTRAINT FK_DepartmentMemberships_Department FOREIGN KEY (DepartmentId, OrganizationId) REFERENCES [talentmatch].Departments(Id, OrganizationId),
    CONSTRAINT CK_DepartmentMemberships_Status CHECK ((Status = 'active' AND RevokedAt IS NULL) OR (Status = 'revoked' AND RevokedAt IS NOT NULL))
);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_DepartmentMemberships_ActiveUserDepartment')
    CREATE UNIQUE INDEX UX_DepartmentMemberships_ActiveUserDepartment ON [talentmatch].DepartmentMemberships (UserId, DepartmentId) WHERE Status = 'active';

IF NOT EXISTS (SELECT * FROM sys.foreign_keys WHERE name = 'FK_OrganizationMemberships_DefaultDepartmentMembership')
    ALTER TABLE [talentmatch].OrganizationMemberships ADD CONSTRAINT FK_OrganizationMemberships_DefaultDepartmentMembership
        FOREIGN KEY (DefaultDepartmentMembershipId, UserId, OrganizationId)
        REFERENCES [talentmatch].DepartmentMemberships (Id, UserId, OrganizationId);

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'RoleGroupMappings' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].RoleGroupMappings (
    Id NVARCHAR(36) NOT NULL PRIMARY KEY,
    TenantId NVARCHAR(36) NOT NULL,
    GroupObjectId NVARCHAR(36) NOT NULL,
    Role NVARCHAR(30) NOT NULL,
    OrganizationId NVARCHAR(36) NULL,
    DepartmentId NVARCHAR(36) NULL,
    Enabled BIT NOT NULL DEFAULT 1,
    Purpose NVARCHAR(20) NOT NULL DEFAULT 'scoped',
    CreatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedBy NVARCHAR(100) NOT NULL,
    CONSTRAINT UQ_RoleGroupMappings_TenantGroup UNIQUE (TenantId, GroupObjectId),
    CONSTRAINT UQ_RoleGroupMappings_IdTenantGroup UNIQUE (Id, TenantId, GroupObjectId),
    CONSTRAINT CK_RoleGroupMappings_Purpose CHECK (Purpose IN ('scoped', 'system_admin')),
    CONSTRAINT CK_RoleGroupMappings_Scope CHECK ((Role = 'admin' AND OrganizationId IS NULL AND DepartmentId IS NULL) OR (Role = 'organization_admin' AND OrganizationId IS NOT NULL AND DepartmentId IS NULL) OR (Role = 'recruiter' AND OrganizationId IS NOT NULL AND DepartmentId IS NOT NULL) OR (Role = 'business_panel' AND OrganizationId IS NOT NULL))
);

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'RoleAssignments' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].RoleAssignments (
    Id NVARCHAR(36) NOT NULL PRIMARY KEY,
    UserId NVARCHAR(36) NOT NULL REFERENCES [talentmatch].Users(Id),
    TenantId NVARCHAR(36) NOT NULL,
    UserObjectId NVARCHAR(36) NOT NULL,
    Role NVARCHAR(30) NOT NULL,
    OrganizationId NVARCHAR(36) NULL,
    DepartmentId NVARCHAR(36) NULL,
    RoleGroupMappingId NVARCHAR(36) NULL REFERENCES [talentmatch].RoleGroupMappings(Id),
    Source NVARCHAR(20) NOT NULL,
    ManagementSource NVARCHAR(20) NOT NULL DEFAULT 'independent',
    ManagedTransitionId NVARCHAR(36) NULL,
    Status NVARCHAR(20) NOT NULL DEFAULT 'active',
    EffectiveAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    RevokedAt DATETIME2 NULL,
    CreatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedBy NVARCHAR(100) NOT NULL,
    CONSTRAINT CK_RoleAssignments_Status CHECK ((Status = 'active' AND RevokedAt IS NULL) OR (Status = 'revoked' AND RevokedAt IS NOT NULL)),
    CONSTRAINT CK_RoleAssignments_Source CHECK (Source IN ('group', 'delegated', 'bootstrap')),
    CONSTRAINT CK_RoleAssignments_SourceMapping CHECK ((Source = 'group' AND RoleGroupMappingId IS NOT NULL) OR (Source IN ('delegated', 'bootstrap') AND RoleGroupMappingId IS NULL)),
    CONSTRAINT CK_RoleAssignments_ManagementSource CHECK (ManagementSource IN ('deployment', 'application', 'independent'))
);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_RoleAssignments_ActiveGroup')
    CREATE UNIQUE INDEX UX_RoleAssignments_ActiveGroup ON [talentmatch].RoleAssignments (TenantId, UserObjectId, RoleGroupMappingId) WHERE Status = 'active' AND Source = 'group' AND RoleGroupMappingId IS NOT NULL;
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_RoleAssignments_ActiveDelegated')
    CREATE UNIQUE INDEX UX_RoleAssignments_ActiveDelegated ON [talentmatch].RoleAssignments (TenantId, UserObjectId, Role, OrganizationId, DepartmentId) WHERE Status = 'active' AND Source = 'delegated';

-- 20. SYSTEM ADMINISTRATION
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'AdministrationTransitions' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].AdministrationTransitions (
    Id NVARCHAR(36) NOT NULL PRIMARY KEY,
    TargetKey NVARCHAR(300) NOT NULL,
    DesiredFingerprint NVARCHAR(64) NOT NULL,
    PriorConfiguration NVARCHAR(MAX) NULL,
    CandidateConfiguration NVARCHAR(MAX) NOT NULL,
    Phase NVARCHAR(32) NOT NULL,
    CommittedVersion INT NOT NULL,
    CandidateVersion INT NOT NULL,
    LeaseOwner NVARCHAR(128) NOT NULL,
    LeaseExpiresAt DATETIME2 NOT NULL,
    FencingToken BIGINT NOT NULL,
    ExternalOperations NVARCHAR(MAX) NOT NULL DEFAULT '[]',
    PriorSqlAdministrator NVARCHAR(MAX) NULL,
    GrantInventory NVARCHAR(MAX) NOT NULL DEFAULT '[]',
    StartedAt DATETIME2 NOT NULL,
    UpdatedAt DATETIME2 NOT NULL,
    ActorId NVARCHAR(128) NOT NULL,
    CorrelationId NVARCHAR(64) NOT NULL,
    FailureCode NVARCHAR(100) NULL,
    SupersedesTransitionId NVARCHAR(36) NULL,
    SupersededByTransitionId NVARCHAR(36) NULL,
    SupersededAt DATETIME2 NULL,
    CONSTRAINT UQ_AdministrationTransitions_IdCandidate UNIQUE (Id, CandidateVersion),
    CONSTRAINT CK_AdministrationTransitions_Version CHECK (CommittedVersion >= 0 AND CandidateVersion > CommittedVersion AND FencingToken > 0),
    CONSTRAINT CK_AdministrationTransitions_Phase CHECK (Phase IN ('preflight','prepared','sql_switched','replacement_verified','authority_committed','retiring','complete','failed','rollback_pending','rolled_back'))
);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_AdministrationTransitions_Fingerprint')
    CREATE UNIQUE INDEX UX_AdministrationTransitions_Fingerprint ON [talentmatch].AdministrationTransitions (TargetKey, DesiredFingerprint, CandidateVersion);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_AdministrationTransitions_LiveTarget')
    CREATE UNIQUE INDEX UX_AdministrationTransitions_LiveTarget ON [talentmatch].AdministrationTransitions (TargetKey)
    WHERE Phase IN ('preflight','prepared','sql_switched','replacement_verified','authority_committed','retiring','failed','rollback_pending') AND SupersededByTransitionId IS NULL;

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'SystemAdministrationConfigurations' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].SystemAdministrationConfigurations (
    Id NVARCHAR(36) NOT NULL PRIMARY KEY,
    EnvironmentKey NVARCHAR(100) NOT NULL,
    TenantId NVARCHAR(36) NOT NULL,
    SqlTargetKey NVARCHAR(300) NOT NULL,
    Mode NVARCHAR(20) NOT NULL,
    GroupObjectId NVARCHAR(36) NULL,
    LegacyIndividualObjectId NVARCHAR(36) NULL,
    SystemRoleGroupMappingId NVARCHAR(36) NULL,
    InitialOrganizationId NVARCHAR(36) NOT NULL REFERENCES [talentmatch].Organizations(Id),
    InitialDepartmentId NVARCHAR(36) NOT NULL,
    AuthorityVersion INT NOT NULL,
    CommittedTransitionId NVARCHAR(36) NULL REFERENCES [talentmatch].AdministrationTransitions(Id),
    CommittedAt DATETIME2 NOT NULL,
    CommittedBy NVARCHAR(128) NOT NULL,
    CONSTRAINT UQ_SystemAdministrationConfigurations_Target UNIQUE (EnvironmentKey, TenantId, SqlTargetKey),
    CONSTRAINT FK_SystemAdministrationConfigurations_InitialDepartment FOREIGN KEY (InitialDepartmentId, InitialOrganizationId) REFERENCES [talentmatch].Departments(Id, OrganizationId),
    CONSTRAINT FK_SystemAdministrationConfigurations_Mapping FOREIGN KEY (SystemRoleGroupMappingId, TenantId, GroupObjectId) REFERENCES [talentmatch].RoleGroupMappings(Id, TenantId, GroupObjectId),
    CONSTRAINT CK_SystemAdministrationConfigurations_Version CHECK (AuthorityVersion >= 0),
    CONSTRAINT CK_SystemAdministrationConfigurations_Mode CHECK ((Mode = 'group' AND GroupObjectId IS NOT NULL AND LegacyIndividualObjectId IS NULL AND SystemRoleGroupMappingId IS NOT NULL)
      OR (Mode = 'individual' AND GroupObjectId IS NULL AND LegacyIndividualObjectId IS NOT NULL AND SystemRoleGroupMappingId IS NULL))
);

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'VerificationReceipts' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].VerificationReceipts (
    Id NVARCHAR(36) NOT NULL PRIMARY KEY,
    TransitionId NVARCHAR(36) NOT NULL,
    CandidateVersion INT NOT NULL,
    Mode NVARCHAR(20) NOT NULL CHECK (Mode IN ('group','individual')),
    PrincipalObjectId NVARCHAR(36) NOT NULL,
    TenantId NVARCHAR(36) NOT NULL,
    MemberObjectId NVARCHAR(36) NOT NULL,
    CollectionStartedAt DATETIME2 NOT NULL,
    CollectedAt DATETIME2 NOT NULL,
    EvidenceExpiresAt DATETIME2 NOT NULL,
    Complete BIT NOT NULL,
    CompositionValidated BIT NOT NULL,
    AccountEnabled BIT NOT NULL,
    UserType NVARCHAR(20) NOT NULL,
    IsActive BIT NOT NULL,
    Stack NVARCHAR(10) NOT NULL CHECK (Stack IN ('stack-a','stack-b','sql')),
    RuntimeVersion NVARCHAR(100) NOT NULL,
    CapabilityInventoryVersion NVARCHAR(100) NOT NULL,
    CapabilityInventoryPassed BIT NOT NULL,
    SqlTargetKey NVARCHAR(300) NOT NULL,
    SqlAdministratorObjectId NVARCHAR(36) NOT NULL,
    SqlBootstrapPassed BIT NOT NULL,
    VerifiedAt DATETIME2 NOT NULL,
    ExpiresAt DATETIME2 NOT NULL,
    AuditEventId NVARCHAR(36) NOT NULL REFERENCES [talentmatch].ProcessingEvents(Id),
    CorrelationId NVARCHAR(64) NOT NULL,
    CONSTRAINT FK_VerificationReceipts_Transition FOREIGN KEY (TransitionId, CandidateVersion) REFERENCES [talentmatch].AdministrationTransitions(Id, CandidateVersion),
    CONSTRAINT CK_VerificationReceipts_Eligibility CHECK (Complete = 1 AND CompositionValidated = 1 AND AccountEnabled = 1 AND UserType = 'Member' AND IsActive = 1 AND CapabilityInventoryPassed = 1 AND (Stack <> 'sql' OR SqlBootstrapPassed = 1)),
    CONSTRAINT CK_VerificationReceipts_Interval CHECK (CollectionStartedAt <= CollectedAt AND CollectedAt <= VerifiedAt AND VerifiedAt < ExpiresAt AND ExpiresAt <= EvidenceExpiresAt AND EvidenceExpiresAt <= DATEADD(MINUTE, 5, CollectionStartedAt))
);

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'ManagedGrantProvenance' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].ManagedGrantProvenance (
    Id NVARCHAR(36) NOT NULL PRIMARY KEY,
    PrincipalObjectId NVARCHAR(36) NOT NULL,
    PrincipalSid NVARCHAR(200) NULL,
    Resource NVARCHAR(300) NOT NULL,
    Permission NVARCHAR(100) NOT NULL,
    ManagementSource NVARCHAR(20) NOT NULL CHECK (ManagementSource IN ('deployment','application','independent')),
    OriginatingTransitionId NVARCHAR(36) NULL REFERENCES [talentmatch].AdministrationTransitions(Id),
    AdoptingTransitionId NVARCHAR(36) NULL REFERENCES [talentmatch].AdministrationTransitions(Id),
    RetiringTransitionId NVARCHAR(36) NULL REFERENCES [talentmatch].AdministrationTransitions(Id),
    BeforeState NVARCHAR(MAX) NOT NULL,
    AfterState NVARCHAR(MAX) NOT NULL,
    CreatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    UpdatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
);
IF NOT EXISTS (SELECT * FROM sys.foreign_keys WHERE name = 'FK_RoleAssignments_ManagedTransition')
    ALTER TABLE [talentmatch].RoleAssignments ADD CONSTRAINT FK_RoleAssignments_ManagedTransition
    FOREIGN KEY (ManagedTransitionId) REFERENCES [talentmatch].AdministrationTransitions(Id);

-- 19. OPTIONAL PARALLEL UPLOADS
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'UploadSettings' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].UploadSettings (
    Id                      NVARCHAR(64)  NOT NULL CONSTRAINT PK_UploadSettings PRIMARY KEY,
    FileConcurrency         INT           NOT NULL,
    MaxIndividualFileBytes  BIGINT        NOT NULL,
    MaxInFlightBytes        BIGINT        NOT NULL,
    ThroughputRefreshIntervalSeconds INT NOT NULL DEFAULT 60,
    StatusPollingIntervalSeconds INT NOT NULL DEFAULT 60,
    ConcurrencyVersion      INT           NOT NULL,
    CreatedAt               DATETIME2     NOT NULL,
    CreatedBy               NVARCHAR(128) NOT NULL,
    UpdatedAt               DATETIME2     NOT NULL,
    UpdatedBy               NVARCHAR(128) NOT NULL,
    CONSTRAINT CK_UploadSettings_FileConcurrency CHECK (FileConcurrency > 0),
    CONSTRAINT CK_UploadSettings_MaxIndividualFileBytes CHECK (MaxIndividualFileBytes > 0),
    CONSTRAINT CK_UploadSettings_MaxInFlightBytes CHECK (MaxInFlightBytes >= MaxIndividualFileBytes),
    CONSTRAINT CK_UploadSettings_Singleton CHECK (Id = 'optional-file-upload'),
    CONSTRAINT CK_UploadSettings_ThroughputRefresh CHECK (ThroughputRefreshIntervalSeconds BETWEEN 1 AND 4294967),
    CONSTRAINT CK_UploadSettings_StatusPolling CHECK (StatusPollingIntervalSeconds BETWEEN 1 AND 4294967)
);

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'talentmatch.UploadSettings') AND name = 'ThroughputRefreshIntervalSeconds')
    ALTER TABLE [talentmatch].UploadSettings ADD ThroughputRefreshIntervalSeconds INT NOT NULL DEFAULT 60
        CONSTRAINT CK_UploadSettings_ThroughputRefresh CHECK (ThroughputRefreshIntervalSeconds BETWEEN 1 AND 4294967);
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'talentmatch.UploadSettings') AND name = 'StatusPollingIntervalSeconds')
    ALTER TABLE [talentmatch].UploadSettings ADD StatusPollingIntervalSeconds INT NOT NULL DEFAULT 60
        CONSTRAINT CK_UploadSettings_StatusPolling CHECK (StatusPollingIntervalSeconds BETWEEN 1 AND 4294967);

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'UploadSessions' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].UploadSessions (
    Id                      NVARCHAR(36)  NOT NULL CONSTRAINT PK_UploadSessions PRIMARY KEY,
    JobId                   NVARCHAR(36)  NOT NULL,
    OwnerActorId            NVARCHAR(128) NOT NULL,
    OwnerDisplayName        NVARCHAR(200) NULL,
    AllowDuplicates         BIT           NOT NULL,
    Status                  NVARCHAR(20)  NOT NULL,
    FileConcurrency         INT           NOT NULL,
    MaxIndividualFileBytes  BIGINT        NOT NULL,
    MaxInFlightBytes        BIGINT        NOT NULL,
    TotalItemCount          INT           NOT NULL,
    WaitingCount            INT           NOT NULL,
    ActiveCount             INT           NOT NULL,
    SucceededCount          INT           NOT NULL,
    SkippedCount            INT           NOT NULL,
    FailedCount             INT           NOT NULL,
    InterruptedCount        INT           NOT NULL,
    TerminalItemCount       INT           NOT NULL,
    CorrelationId           NVARCHAR(64)  NOT NULL,
    LastHeartbeatAt         DATETIME2     NOT NULL,
    CreatedAt               DATETIME2     NOT NULL,
    StartedAt               DATETIME2     NULL,
    CompletedAt             DATETIME2     NULL,
    ConcurrencyVersion      INT           NOT NULL,
    CONSTRAINT FK_UploadSessions_Jobs_JobId FOREIGN KEY (JobId) REFERENCES [talentmatch].Jobs(Id),
    CONSTRAINT CK_UploadSessions_Counts CHECK (TotalItemCount > 0 AND WaitingCount >= 0 AND ActiveCount >= 0 AND SucceededCount >= 0 AND SkippedCount >= 0 AND FailedCount >= 0 AND InterruptedCount >= 0 AND TerminalItemCount >= 0),
    CONSTRAINT CK_UploadSessions_Limits CHECK (FileConcurrency > 0 AND MaxIndividualFileBytes > 0 AND MaxInFlightBytes >= MaxIndividualFileBytes),
    CONSTRAINT CK_UploadSessions_Status CHECK (Status IN ('active', 'completed'))
);

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'UploadItems' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].UploadItems (
    Id                      NVARCHAR(36)   NOT NULL CONSTRAINT PK_UploadItems PRIMARY KEY,
    SessionId               NVARCHAR(36)   NOT NULL,
    OccurrenceKey           NVARCHAR(36)   NOT NULL,
    Ordinal                 INT            NOT NULL,
    FileName                NVARCHAR(500)  NOT NULL,
    MimeType                NVARCHAR(200)  NOT NULL,
    RawSizeBytes            BIGINT         NOT NULL,
    Status                  NVARCHAR(32)   NOT NULL,
    AttemptCount            INT            NOT NULL,
    ContentFingerprint      NVARCHAR(64)   NULL,
    ApplicationId           NVARCHAR(36)   NULL,
    OutcomeCode             NVARCHAR(100)  NULL,
    OutcomeMessage          NVARCHAR(1000) NULL,
    LastHttpStatus          INT            NULL,
    LastAttemptAt           DATETIME2      NULL,
    NextRetryAt             DATETIME2      NULL,
    CreatedAt               DATETIME2      NOT NULL,
    UpdatedAt               DATETIME2      NOT NULL,
    CompletedAt             DATETIME2      NULL,
    ConcurrencyVersion      INT            NOT NULL,
    CONSTRAINT FK_UploadItems_Applications_ApplicationId FOREIGN KEY (ApplicationId) REFERENCES [talentmatch].Applications(Id),
    CONSTRAINT FK_UploadItems_UploadSessions_SessionId FOREIGN KEY (SessionId) REFERENCES [talentmatch].UploadSessions(Id) ON DELETE CASCADE,
    CONSTRAINT CK_UploadItems_Application CHECK ((Status = 'succeeded' AND ApplicationId IS NOT NULL) OR (Status <> 'succeeded' AND ApplicationId IS NULL)),
    CONSTRAINT CK_UploadItems_Attempts CHECK (AttemptCount >= 0 AND AttemptCount <= 4),
    CONSTRAINT CK_UploadItems_RawSizeBytes CHECK (RawSizeBytes >= 0),
    CONSTRAINT CK_UploadItems_Status CHECK (Status IN ('waiting', 'throttled', 'uploading', 'retrying', 'succeeded', 'skipped_duplicate', 'failed', 'interrupted'))
);

IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_UploadItems_ApplicationId' AND object_id = OBJECT_ID('talentmatch.UploadItems'))
    CREATE UNIQUE INDEX IX_UploadItems_ApplicationId ON [talentmatch].UploadItems (ApplicationId) WHERE ApplicationId IS NOT NULL;
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_UploadItems_SessionId_ContentFingerprint' AND object_id = OBJECT_ID('talentmatch.UploadItems'))
    CREATE INDEX IX_UploadItems_SessionId_ContentFingerprint ON [talentmatch].UploadItems (SessionId, ContentFingerprint);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_UploadItems_SessionId_OccurrenceKey' AND object_id = OBJECT_ID('talentmatch.UploadItems'))
    CREATE UNIQUE INDEX IX_UploadItems_SessionId_OccurrenceKey ON [talentmatch].UploadItems (SessionId, OccurrenceKey);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_UploadItems_SessionId_Ordinal' AND object_id = OBJECT_ID('talentmatch.UploadItems'))
    CREATE UNIQUE INDEX IX_UploadItems_SessionId_Ordinal ON [talentmatch].UploadItems (SessionId, Ordinal);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_UploadItems_SessionId_Status_Ordinal' AND object_id = OBJECT_ID('talentmatch.UploadItems'))
    CREATE INDEX IX_UploadItems_SessionId_Status_Ordinal ON [talentmatch].UploadItems (SessionId, Status, Ordinal);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_UploadItems_Status_UpdatedAt' AND object_id = OBJECT_ID('talentmatch.UploadItems'))
    CREATE INDEX IX_UploadItems_Status_UpdatedAt ON [talentmatch].UploadItems (Status, UpdatedAt);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_UploadSessions_JobId_CreatedAt' AND object_id = OBJECT_ID('talentmatch.UploadSessions'))
    CREATE INDEX IX_UploadSessions_JobId_CreatedAt ON [talentmatch].UploadSessions (JobId, CreatedAt);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_UploadSessions_OwnerActorId_CreatedAt' AND object_id = OBJECT_ID('talentmatch.UploadSessions'))
    CREATE INDEX IX_UploadSessions_OwnerActorId_CreatedAt ON [talentmatch].UploadSessions (OwnerActorId, CreatedAt);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_UploadSessions_Status_LastHeartbeatAt' AND object_id = OBJECT_ID('talentmatch.UploadSessions'))
    CREATE INDEX IX_UploadSessions_Status_LastHeartbeatAt ON [talentmatch].UploadSessions (Status, LastHeartbeatAt);

-- =============================================================================
-- Bulk scoring from SharePoint / OneDrive (specs/001-sharepoint-bulk-scoring)
-- Five additive tables. Generated from the EF model for SQL Server (AddBulkScoring); the test
-- BulkSchemaFileTests keeps this section identical to the model. No existing table is touched.
-- =============================================================================
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'BulkImportSettings' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].[BulkImportSettings] (
    [Id] int NOT NULL,
    [MaxFilesPerRequest] int NOT NULL,
    [ConcurrencyVersion] int NOT NULL,
    [UpdatedAt] datetime2 NOT NULL,
    [UpdatedByActorId] nvarchar(128) NOT NULL,
    CONSTRAINT [PK_BulkImportSettings] PRIMARY KEY ([Id]),
    CONSTRAINT [CK_BulkImportSettings_MaxFiles] CHECK (MaxFilesPerRequest > 0),
    CONSTRAINT [CK_BulkImportSettings_Singleton] CHECK (Id = 1)
);

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'BulkScoringRequests' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].[BulkScoringRequests] (
    [Id] nvarchar(36) NOT NULL,
    [JobId] nvarchar(36) NOT NULL,
    [OwnerActorId] nvarchar(128) NOT NULL,
    [Status] nvarchar(20) NOT NULL,
    [Outcome] nvarchar(20) NULL,
    [SourceKind] nvarchar(20) NOT NULL,
    [SourceDriveId] nvarchar(200) NOT NULL,
    [SourceFolderItemId] nvarchar(200) NOT NULL,
    [SourceFolderName] nvarchar(500) NOT NULL,
    [SourceFolderPath] nvarchar(2000) NOT NULL,
    [SourceWebUrl] nvarchar(2048) NOT NULL,
    [AccessModel] nvarchar(20) NOT NULL,
    [SourceTenantId] nvarchar(64) NOT NULL,
    [OwningStack] nvarchar(1) NULL,
    [ConvertToRasterPdf] bit NOT NULL,
    [AllowDuplicates] bit NOT NULL,
    [JobConfigVersionId] nvarchar(36) NULL,
    [LimitsJson] nvarchar(max) NOT NULL,
    [DiscoveryStatus] nvarchar(20) NOT NULL,
    [DiscoveryCursorJson] nvarchar(max) NULL,
    [EntriesScanned] int NOT NULL,
    [DiscoveryStepCount] int NOT NULL,
    [ExcludedByReasonJson] nvarchar(max) NOT NULL,
    [RetryOfRequestId] nvarchar(36) NULL,
    [ExpiresAt] datetime2 NULL,
    [CreatedAt] datetime2 NOT NULL,
    [ConfirmedAt] datetime2 NULL,
    [CancelRequestedAt] datetime2 NULL,
    [CancelledByActorId] nvarchar(128) NULL,
    [TerminalAt] datetime2 NULL,
    [AcknowledgedAt] datetime2 NULL,
    [ConcurrencyVersion] int NOT NULL,
    [CorrelationId] nvarchar(64) NOT NULL,
    [DiscoveredCount] int NOT NULL,
    [ExcludedCount] int NOT NULL,
    [InaccessibleCount] int NOT NULL,
    [WaitingCount] int NOT NULL,
    [ImportingCount] int NOT NULL,
    [ConvertingCount] int NOT NULL,
    [ScoringCount] int NOT NULL,
    [CompletedCount] int NOT NULL,
    [FailedCount] int NOT NULL,
    [SkippedCount] int NOT NULL,
    [CancelledCount] int NOT NULL,
    [TotalEligibleBytes] bigint NOT NULL,
    CONSTRAINT [PK_BulkScoringRequests] PRIMARY KEY ([Id]),
    CONSTRAINT [CK_BulkScoringRequests_AccessModel] CHECK (AccessModel IN ('same_tenant', 'cross_tenant')),
    CONSTRAINT [CK_BulkScoringRequests_Counts] CHECK (DiscoveredCount >= 0 AND ExcludedCount >= 0 AND InaccessibleCount >= 0 AND WaitingCount >= 0 AND ImportingCount >= 0 AND ConvertingCount >= 0 AND ScoringCount >= 0 AND CompletedCount >= 0 AND FailedCount >= 0 AND SkippedCount >= 0 AND CancelledCount >= 0 AND TotalEligibleBytes >= 0 AND EntriesScanned >= 0 AND DiscoveryStepCount >= 0),
    CONSTRAINT [CK_BulkScoringRequests_DiscoveryStatus] CHECK (DiscoveryStatus IN ('more_available', 'complete', 'limit_reached')),
    CONSTRAINT [CK_BulkScoringRequests_Outcome] CHECK (Outcome IS NULL OR Outcome IN ('all_succeeded', 'partial', 'failed', 'cancelled')),
    CONSTRAINT [CK_BulkScoringRequests_OutcomeIffCompleted] CHECK ((Outcome IS NULL AND Status <> 'completed') OR (Outcome IS NOT NULL AND Status = 'completed')),
    CONSTRAINT [CK_BulkScoringRequests_OwningStack] CHECK ((AccessModel = 'same_tenant' AND OwningStack IS NOT NULL AND OwningStack IN ('A', 'B')) OR (AccessModel = 'cross_tenant' AND OwningStack IS NULL)),
    CONSTRAINT [CK_BulkScoringRequests_SourceKind] CHECK (SourceKind IN ('sharepoint', 'onedrive')),
    CONSTRAINT [CK_BulkScoringRequests_Status] CHECK (Status IN ('draft', 'active', 'completed')),
    CONSTRAINT [FK_BulkScoringRequests_BulkScoringRequests_RetryOfRequestId] FOREIGN KEY ([RetryOfRequestId]) REFERENCES [talentmatch].[BulkScoringRequests] ([Id]),
    CONSTRAINT [FK_BulkScoringRequests_Jobs_JobId] FOREIGN KEY ([JobId]) REFERENCES [talentmatch].[Jobs] ([Id]) ON DELETE CASCADE
);

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'BulkScoringItems' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].[BulkScoringItems] (
    [Id] nvarchar(36) NOT NULL,
    [RequestId] nvarchar(36) NOT NULL,
    [Ordinal] int NOT NULL,
    [SourceDriveId] nvarchar(200) NOT NULL,
    [SourceDriveItemId] nvarchar(200) NOT NULL,
    [SourceETag] nvarchar(200) NOT NULL,
    [FileName] nvarchar(500) NOT NULL,
    [SourcePath] nvarchar(2000) NOT NULL,
    [MimeType] nvarchar(200) NOT NULL,
    [SizeBytes] bigint NOT NULL,
    [ExcludedWhenRasterized] bit NOT NULL,
    [Status] nvarchar(20) NOT NULL,
    [ReasonCode] nvarchar(40) NULL,
    [ReasonMessage] nvarchar(1000) NULL,
    [Fingerprint] nvarchar(64) NULL,
    [FingerprintClaimed] bit NOT NULL,
    [ApplicationId] nvarchar(36) NULL,
    [DocumentId] nvarchar(36) NULL,
    [ScoredVersion] nvarchar(20) NULL,
    [PageCount] int NULL,
    [ConvertedSizeBytes] bigint NULL,
    [SourceStoredAt] datetime2 NULL,
    [ConvertedStoredAt] datetime2 NULL,
    [ApplicationCreatedAt] datetime2 NULL,
    [HandedOffAt] datetime2 NULL,
    [Attempt] int NOT NULL,
    [NextAttemptAt] datetime2 NULL,
    [LeaseOwner] nvarchar(100) NULL,
    [LeaseUntil] datetime2 NULL,
    [RetryOfItemId] nvarchar(36) NULL,
    [CreatedAt] datetime2 NOT NULL,
    [UpdatedAt] datetime2 NOT NULL,
    [TerminalAt] datetime2 NULL,
    CONSTRAINT [PK_BulkScoringItems] PRIMARY KEY ([Id]),
    CONSTRAINT [CK_BulkScoringItems_Reason] CHECK (ReasonCode IS NULL OR ReasonCode IN ('unsupported_type', 'file_too_large', 'limit_exceeded', 'empty_file', 'not_convertible', 'access_denied', 'authorization_lapsed', 'source_missing', 'source_changed', 'duplicate_in_request', 'duplicate_in_job', 'conversion_failed', 'conversion_timeout', 'converted_too_large', 'scoring_failed', 'cancelled_by_user', 'transient_exhausted')),
    CONSTRAINT [CK_BulkScoringItems_ScoredVersion] CHECK (ScoredVersion IS NULL OR ScoredVersion IN ('original', 'converted')),
    CONSTRAINT [CK_BulkScoringItems_Sizes] CHECK (SizeBytes >= 0 AND Attempt >= 0),
    CONSTRAINT [CK_BulkScoringItems_Status] CHECK (Status IN ('waiting', 'importing', 'converting', 'scoring', 'completed', 'failed', 'skipped', 'cancelled')),
    CONSTRAINT [FK_BulkScoringItems_BulkScoringItems_RetryOfItemId] FOREIGN KEY ([RetryOfItemId]) REFERENCES [talentmatch].[BulkScoringItems] ([Id]),
    CONSTRAINT [FK_BulkScoringItems_BulkScoringRequests_RequestId] FOREIGN KEY ([RequestId]) REFERENCES [talentmatch].[BulkScoringRequests] ([Id]) ON DELETE CASCADE
);

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'BulkScoringItemContents' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].[BulkScoringItemContents] (
    [ItemId] nvarchar(36) NOT NULL,
    [Kind] nvarchar(20) NOT NULL,
    [BlobUri] nvarchar(2048) NULL,
    [ContentBase64] nvarchar(max) NULL,
    [SizeBytes] bigint NOT NULL,
    [Sha256] nvarchar(64) NOT NULL,
    [CreatedAt] datetime2 NOT NULL,
    CONSTRAINT [PK_BulkScoringItemContents] PRIMARY KEY ([ItemId], [Kind]),
    CONSTRAINT [CK_BulkScoringItemContents_Kind] CHECK (Kind IN ('original', 'converted')),
    CONSTRAINT [CK_BulkScoringItemContents_OneLocation] CHECK ((BlobUri IS NOT NULL AND ContentBase64 IS NULL) OR (BlobUri IS NULL AND ContentBase64 IS NOT NULL)),
    CONSTRAINT [CK_BulkScoringItemContents_Size] CHECK (SizeBytes >= 0),
    CONSTRAINT [FK_BulkScoringItemContents_BulkScoringItems_ItemId] FOREIGN KEY ([ItemId]) REFERENCES [talentmatch].[BulkScoringItems] ([Id]) ON DELETE CASCADE
);

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'BulkRequestAuthorizations' AND schema_id = SCHEMA_ID('talentmatch'))
CREATE TABLE [talentmatch].[BulkRequestAuthorizations] (
    [RequestId] nvarchar(36) NOT NULL,
    [RecruiterActorId] nvarchar(128) NOT NULL,
    [Payload] varbinary(max) NULL,
    [WrappedDataKey] varbinary(max) NULL,
    [KeyVersion] nvarchar(200) NOT NULL,
    [Status] nvarchar(20) NOT NULL,
    [LapseReason] nvarchar(100) NULL,
    [ObtainedAt] datetime2 NOT NULL,
    [LastUsedAt] datetime2 NULL,
    [LapsedAt] datetime2 NULL,
    [DiscardedAt] datetime2 NULL,
    CONSTRAINT [PK_BulkRequestAuthorizations] PRIMARY KEY ([RequestId]),
    CONSTRAINT [CK_BulkRequestAuthorizations_NoMaterialWhenInactive] CHECK (Status = 'active' OR (Payload IS NULL AND WrappedDataKey IS NULL)),
    CONSTRAINT [CK_BulkRequestAuthorizations_Status] CHECK (Status IN ('active', 'lapsed', 'discarded')),
    CONSTRAINT [FK_BulkRequestAuthorizations_BulkScoringRequests_RequestId] FOREIGN KEY ([RequestId]) REFERENCES [talentmatch].[BulkScoringRequests] ([Id]) ON DELETE CASCADE
);

IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_BulkScoringRequests_JobId_CreatedAt' AND object_id = OBJECT_ID('talentmatch.BulkScoringRequests'))
    CREATE INDEX [IX_BulkScoringRequests_JobId_CreatedAt] ON [talentmatch].[BulkScoringRequests] ([JobId], [CreatedAt]);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_BulkScoringRequests_OwnerActorId_Status_AcknowledgedAt' AND object_id = OBJECT_ID('talentmatch.BulkScoringRequests'))
    CREATE INDEX [IX_BulkScoringRequests_OwnerActorId_Status_AcknowledgedAt] ON [talentmatch].[BulkScoringRequests] ([OwnerActorId], [Status], [AcknowledgedAt]);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_BulkScoringRequests_RetryOfRequestId' AND object_id = OBJECT_ID('talentmatch.BulkScoringRequests'))
    CREATE INDEX [IX_BulkScoringRequests_RetryOfRequestId] ON [talentmatch].[BulkScoringRequests] ([RetryOfRequestId]);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_BulkScoringRequests_Status_ExpiresAt' AND object_id = OBJECT_ID('talentmatch.BulkScoringRequests'))
   AND COL_LENGTH('talentmatch.BulkScoringRequests', 'AccessModel') IS NOT NULL
    CREATE INDEX [IX_BulkScoringRequests_Status_ExpiresAt] ON [talentmatch].[BulkScoringRequests] ([Status], [ExpiresAt]);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_BulkScoringRequests_Status_OwningStack' AND object_id = OBJECT_ID('talentmatch.BulkScoringRequests'))
   AND COL_LENGTH('talentmatch.BulkScoringRequests', 'AccessModel') IS NOT NULL
   AND COL_LENGTH('talentmatch.BulkScoringRequests', 'OwningStack') IS NOT NULL
    EXEC(N'CREATE INDEX [IX_BulkScoringRequests_Status_OwningStack] ON [talentmatch].[BulkScoringRequests] ([Status], [OwningStack]);');
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_BulkScoringItems_RequestId_Ordinal' AND object_id = OBJECT_ID('talentmatch.BulkScoringItems'))
    CREATE INDEX [IX_BulkScoringItems_RequestId_Ordinal] ON [talentmatch].[BulkScoringItems] ([RequestId], [Ordinal]);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_BulkScoringItems_RequestId_SourceDriveItemId' AND object_id = OBJECT_ID('talentmatch.BulkScoringItems'))
    CREATE UNIQUE INDEX [IX_BulkScoringItems_RequestId_SourceDriveItemId] ON [talentmatch].[BulkScoringItems] ([RequestId], [SourceDriveItemId]);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_BulkScoringItems_RequestId_Status' AND object_id = OBJECT_ID('talentmatch.BulkScoringItems'))
    CREATE INDEX [IX_BulkScoringItems_RequestId_Status] ON [talentmatch].[BulkScoringItems] ([RequestId], [Status]);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_BulkScoringItems_RetryOfItemId' AND object_id = OBJECT_ID('talentmatch.BulkScoringItems'))
    CREATE INDEX [IX_BulkScoringItems_RetryOfItemId] ON [talentmatch].[BulkScoringItems] ([RetryOfItemId]);
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_BulkScoringItems_Scoring' AND object_id = OBJECT_ID('talentmatch.BulkScoringItems'))
    CREATE INDEX [IX_BulkScoringItems_Scoring] ON [talentmatch].[BulkScoringItems] ([Status]) WHERE [Status] = 'scoring';
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_BulkScoringItems_Status_NextAttemptAt' AND object_id = OBJECT_ID('talentmatch.BulkScoringItems'))
    CREATE INDEX [IX_BulkScoringItems_Status_NextAttemptAt] ON [talentmatch].[BulkScoringItems] ([Status], [NextAttemptAt]) WHERE [Status] IN ('waiting', 'importing', 'converting');
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_BulkScoringItems_Request_Fingerprint' AND object_id = OBJECT_ID('talentmatch.BulkScoringItems'))
    CREATE UNIQUE INDEX [UX_BulkScoringItems_Request_Fingerprint] ON [talentmatch].[BulkScoringItems] ([RequestId], [Fingerprint]) WHERE [FingerprintClaimed] = 1;
IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_BulkRequestAuthorizations_Status_ObtainedAt' AND object_id = OBJECT_ID('talentmatch.BulkRequestAuthorizations'))
    CREATE INDEX [IX_BulkRequestAuthorizations_Status_ObtainedAt] ON [talentmatch].[BulkRequestAuthorizations] ([Status], [ObtainedAt]);
