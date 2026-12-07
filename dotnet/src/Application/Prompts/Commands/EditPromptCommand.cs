using MediatR;
using TalentMatch.Domain.Entities;
using TalentMatch.Domain.Interfaces;
using TalentMatch.Application.Common.Interfaces;
using TalentMatch.Application.Prompts.Services;

namespace TalentMatch.Application.Prompts.Commands;

public record EditPromptCommand(
    string PromptId,
    string PromptText,
    string Author,
    string ModelId = "o3",
    string ReasoningLevel = "high"
) : IRequest<ScoringPrompt>;

public class EditPromptCommandHandler : IRequestHandler<EditPromptCommand, ScoringPrompt>
{
    private readonly IScoringPromptRepository _promptRepo;
    private readonly IJobRepository _jobRepo;
    private readonly IScoringProfileProvider? _profileProvider;
    private readonly IReasoningModelCatalog? _reasoningModels;

    public EditPromptCommandHandler(
        IScoringPromptRepository promptRepo,
        IJobRepository jobRepo,
        IScoringProfileProvider? profileProvider = null,
        IReasoningModelCatalog? reasoningModels = null)
    {
        _promptRepo = promptRepo;
        _jobRepo = jobRepo;
        _profileProvider = profileProvider;
        _reasoningModels = reasoningModels;
    }

    public async Task<ScoringPrompt> Handle(EditPromptCommand request, CancellationToken ct)
    {
        var existing = await _promptRepo.GetByIdAsync(request.PromptId, ct)
            ?? throw new InvalidOperationException("Prompt not found");

        var job = await _jobRepo.GetByIdAsync(existing.JobId, ct)
            ?? throw new InvalidOperationException("Prompt's job was not found");
        var config = job.ConfigVersions.FirstOrDefault(version => version.Id == job.CurrentConfigVersionId)
            ?? throw new InvalidOperationException(
                "The job has no current rubric. Save and approve the rubric before creating a prompt version.");
        if (!string.Equals(config.RubricApprovalStatus, "approved", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException(
                "The current job rubric must be approved before creating a prompt version.");

        var prompts = await _promptRepo.GetByJobIdAsync(existing.JobId, ct);
        var profile = _reasoningModels is null
            ? _profileProvider?.Current
              ?? new ScoringProfile(request.ModelId.Trim(), request.ReasoningLevel.Trim())
            : await _reasoningModels.ValidateAsync(
                request.ModelId,
                request.ReasoningLevel,
                ct);
        var metadata = ScoringPromptRubricBinding.BindMetadata(existing.GenerationMetadataJson, config);
        var binding = new ScoringPromptRubricBinding(
            config.Id, config.VersionNumber, config.RubricJson, config.MustHavesJson, config.DesiredCriteriaJson);
        var edited = new ScoringPrompt
        {
            JobId = existing.JobId,
            VersionNumber = prompts.Count == 0 ? 1 : prompts.Max(item => item.VersionNumber) + 1,
            PromptText = ScoringPromptRubricBinding.AppendOutputContract(request.PromptText, binding),
            Status = "draft",
            Author = request.Author,
            Source = "manual",
            GenerationMetadataJson = metadata,
            GenerationInstructionVersionId = existing.GenerationInstructionVersionId,
            ModelId = profile.ModelId,
            ReasoningLevel = profile.ReasoningLevel,
        };

        await _promptRepo.AddAsync(edited, ct);
        return edited;
    }
}
