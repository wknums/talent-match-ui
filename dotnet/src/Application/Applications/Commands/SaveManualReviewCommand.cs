using MediatR;
using TalentMatch.Application.Common.Interfaces;
using TalentMatch.Domain.Entities;
using TalentMatch.Domain.Interfaces;
using TalentMatch.Application.Common.Services;
using TalentMatch.Application.Prompts.Services;

namespace TalentMatch.Application.Applications.Commands;

public record SaveManualReviewCommand(
    string ApplicationId,
    string RubricScoresJson,
    string OverallComment,
    double? AdjustedFinalScore,
    string AuditTrailJson,
    bool HumanEdited,
    string? FinalDecision
) : IRequest<ManualReviewData>;

public class SaveManualReviewCommandHandler : IRequestHandler<SaveManualReviewCommand, ManualReviewData>
{
    private readonly IApplicationRepository _applicationRepository;
    private readonly ICurrentUserService _currentUser;
    private readonly IScoringPromptRepository _promptRepository;

    public SaveManualReviewCommandHandler(
        IApplicationRepository applicationRepository,
        ICurrentUserService currentUser,
        IScoringPromptRepository promptRepository)
    {
        _applicationRepository = applicationRepository;
        _currentUser = currentUser;
        _promptRepository = promptRepository;
    }

    public async Task<ManualReviewData> Handle(SaveManualReviewCommand request, CancellationToken cancellationToken)
    {
        var existing = await _applicationRepository.GetManualReviewAsync(request.ApplicationId, cancellationToken);

        var review = existing ?? new ManualReviewData { ApplicationId = request.ApplicationId };
        review.RubricScoresJson = request.RubricScoresJson;
        review.OverallComment = request.OverallComment;
        review.AdjustedFinalScore = ScorePrecision.Round(request.AdjustedFinalScore);
        review.AuditTrailJson = request.AuditTrailJson;
        review.HumanEdited = review.HumanEdited || request.HumanEdited;
        review.UpdatedAt = DateTime.UtcNow;

        var app = await _applicationRepository.GetByIdAsync(request.ApplicationId, cancellationToken)
            ?? throw new InvalidOperationException($"Application {request.ApplicationId} not found.");
        var scoringRuns = await _applicationRepository.GetScoringRunsAsync(request.ApplicationId, cancellationToken);
        if (scoringRuns.Count == 0 && app.FinalScore.HasValue)
            throw LegacyResultViewOnly();
        foreach (var run in scoringRuns)
        {
            var prompt = await _promptRepository.GetByIdAsync(run.PromptVersion, cancellationToken);
            if (prompt is null || ScoringPromptRubricBinding.Read(prompt) is null)
                throw LegacyResultViewOnly();
        }

        var normalizedDecision = NormalizeDecision(request.FinalDecision) ?? app.FinalDecision;
        if (!string.IsNullOrWhiteSpace(normalizedDecision))
        {
            app.FinalDecision = normalizedDecision;
            app.Status = string.Equals(normalizedDecision, "NeedsManualReview", StringComparison.Ordinal)
                ? "NeedsManualReview"
                : "Completed";
        }

        if (request.AdjustedFinalScore.HasValue)
        {
            app.FinalScore = ScorePrecision.Round(request.AdjustedFinalScore.Value);
        }

        app.UpdatedAt = DateTime.UtcNow;
        await _applicationRepository.UpdateAsync(app, cancellationToken);

        var aggregatedResult = await _applicationRepository.GetAggregatedResultAsync(request.ApplicationId, cancellationToken);
        if (aggregatedResult != null)
        {
            if (!string.IsNullOrWhiteSpace(normalizedDecision))
            {
                aggregatedResult.Decision = normalizedDecision;
            }

            if (request.AdjustedFinalScore.HasValue)
            {
                aggregatedResult.FinalScore = ScorePrecision.Round(request.AdjustedFinalScore.Value);
            }

            await _applicationRepository.SetAggregatedResultAsync(aggregatedResult, cancellationToken);
        }

        await _applicationRepository.SetManualReviewAsync(review, cancellationToken);
        return review;
    }

    private static InvalidOperationException LegacyResultViewOnly()
        => new("This result is tied to a legacy prompt and is view-only. Generate a new prompt version before making scoring changes.");

    private static string? NormalizeDecision(string? decision)
    {
        if (string.IsNullOrWhiteSpace(decision))
        {
            return null;
        }

        return decision switch
        {
            "Eligible" => "Eligible",
            "Excluded" => "Excluded",
            "NeedsManualReview" => "NeedsManualReview",
            _ => null,
        };
    }
}
