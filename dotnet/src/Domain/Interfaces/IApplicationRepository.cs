namespace TalentMatch.Domain.Interfaces;

using TalentMatch.Domain.Entities;

public interface IApplicationRepository
{
    Task<IReadOnlyList<Application>> GetByJobIdAsync(string jobId, CancellationToken cancellationToken = default);
    Task<IReadOnlyList<Application>> GetByJobIdAsync(
        string jobId,
        string? list,
        double longlistThreshold,
        double shortlistThreshold,
        bool includeTestCases = false,
        CancellationToken cancellationToken = default);
    Task<ApplicationCounts> GetCountsByJobIdAsync(
        string jobId,
        double longlistThreshold,
        double shortlistThreshold,
        bool includeTestCases = false,
        CancellationToken cancellationToken = default);
    Task<Application?> GetByIdAsync(string id, CancellationToken cancellationToken = default);
    // Production duplicate lookup excludes prompt-test applications (TestRunId != null).
    Task<ApplicationDocument?> FindDocumentByFingerprintAsync(string jobId, string fingerprint, CancellationToken cancellationToken = default);
    Task AddAsync(Application application, CancellationToken cancellationToken = default);
    Task PublishUploadedAsync(IReadOnlyCollection<string> applicationIds, CancellationToken cancellationToken = default);
    Task UpdateAsync(Application application, CancellationToken cancellationToken = default);
    Task AddDocumentAsync(ApplicationDocument document, CancellationToken cancellationToken = default);
    Task<bool> DocumentExistsAsync(string documentId, CancellationToken cancellationToken = default);
    Task<IReadOnlyList<ApplicationDocument>> GetDocumentsAsync(string applicationId, CancellationToken cancellationToken = default);
    Task SetDocumentBlobReferenceAsync(string documentId, string blobUri, string contentSha256, CancellationToken cancellationToken = default);
    Task RecordBulkScoringConfigVersionAsync(
        IReadOnlyCollection<string> applicationIds, string scoringConfigVersionId, CancellationToken cancellationToken = default);
    Task AddScoringRunAsync(ScoringRun run, CancellationToken cancellationToken = default);
    Task<IReadOnlyList<ScoringRun>> GetScoringRunsAsync(string applicationId, CancellationToken cancellationToken = default);
    Task<ScoringRun?> GetScoringRunByIdAsync(string scoringRunId, CancellationToken cancellationToken = default);
    Task UpdateScoringRunAsync(ScoringRun run, CancellationToken cancellationToken = default);
    Task SetAggregatedResultAsync(AggregatedResult result, CancellationToken cancellationToken = default);
    Task<AggregatedResult?> GetAggregatedResultAsync(string applicationId, CancellationToken cancellationToken = default);
    Task SetExtractionAsync(ExtractionArtifact extraction, CancellationToken cancellationToken = default);
    Task<ExtractionArtifact?> GetExtractionAsync(string applicationId, CancellationToken cancellationToken = default);
    Task SetManualReviewAsync(ManualReviewData review, CancellationToken cancellationToken = default);
    Task<ManualReviewData?> GetManualReviewAsync(string applicationId, CancellationToken cancellationToken = default);
    Task DeleteAsync(string id, CancellationToken cancellationToken = default);
}

public sealed record ApplicationCounts(
    int Total,
    int Pending,
    int Uploading,
    int Shortlist,
    int Longlist,
    int Excluded,
    int Review,
    int Queued,
    int Scoring,
    int Complete,
    int Failed);
