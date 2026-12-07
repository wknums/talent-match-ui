using System.Text.Json;
using MediatR;
using TalentMatch.Application.Common.Interfaces;
using TalentMatch.Application.Rubrics.Models;
using TalentMatch.Application.Rubrics.Services;
using TalentMatch.Application.Prompts.Services;
using TalentMatch.Domain.Entities;
using TalentMatch.Domain.Interfaces;
using TalentMatch.Domain.Rubrics;

namespace TalentMatch.Application.Prompts.Commands;

public record GeneratePromptCommand(
    string JobId,
    string Author,
    string ModelId = "o3",
    string ReasoningLevel = "high"
) : IRequest<ScoringPrompt>;

public class GeneratePromptCommandHandler : IRequestHandler<GeneratePromptCommand, ScoringPrompt>
{
    private readonly IScoringPromptRepository _promptRepo;
    private readonly IJobRepository _jobRepo;
    private readonly ILlmProxyService? _llmService;
    private readonly IPromptGenerationInstructionRepository? _instructionRepo;
    private readonly IScoringProfileProvider? _profileProvider;
    private readonly IReasoningModelCatalog? _reasoningModels;

    private const string CurrentRubricInstruction = """
        Calculation and eligibility rules must use only the current rubric supplied in this request.
        Its mustHaves and desiredCriteria lists are exhaustive and authoritative, including when empty.
        Use only mustHaves as pass/fail eligibility gates; do not infer gates from category names, descriptions, or examples.
        Desired qualifications must never be treated as must-have eligibility gates.
        Update every calculation, count, denominator, and eligibility rule to match these current lists.
        If mustHaves is empty, the must-have gate passes with no missing criteria.
        Do not restore removed requirements or original requirement types from extraction text or instruction examples.
        These rules override conflicting job-specific or system generation instructions and examples above.
        """;

    // Identical to Stack A system prompt in server/routes/prompts.ts
    public const string DefaultGenerationInstruction = """
        You are an expert at creating scoring prompts for candidate evaluation.
        Given an approved job rubric and a target scoring JSON template derived from that rubric, create a structured scoring prompt that an AI model can use to evaluate candidate applications.
        The prompt should:
        1. Evaluate candidates across all rubric categories with the specified weights
        2. Check all must-have criteria
        3. Consider desired qualifications
        4. Consider all other categories and criteria provided in the rubric and job config
        5. Produce scores from 0-100 for each category
        6. Provide evidence citations from the candidate's documents
        7. Include improvement recommendations
        8. Include all eligibility gate details regardless if they are met or not.
        9. Require the scorer to return JSON that matches the provided target template shape exactly.
        10. Extract the candidate's full name from the application documents and include it in the output JSON.
        Return ONLY the scoring prompt text, ready for use.
        At the end of the prompt, include the instruction to return all output as complete and valid JSON corresponding exactly to the provided rubric-derived template, with no missing keys or partial arrays.
        """;

    public GeneratePromptCommandHandler(
        IScoringPromptRepository promptRepo,
        IJobRepository jobRepo,
        ILlmProxyService? llmService = null,
        IPromptGenerationInstructionRepository? instructionRepo = null,
        IScoringProfileProvider? profileProvider = null,
        IReasoningModelCatalog? reasoningModels = null)
    {
        _promptRepo = promptRepo;
        _jobRepo = jobRepo;
        _llmService = llmService;
        _instructionRepo = instructionRepo;
        _profileProvider = profileProvider;
        _reasoningModels = reasoningModels;
    }

    public async Task<ScoringPrompt> Handle(GeneratePromptCommand request, CancellationToken ct)
    {
        var job = await _jobRepo.GetByIdAsync(request.JobId, ct)
            ?? throw new InvalidOperationException("Job not found");

        // Use the same version as GetJobConfigQuery (Edit Job), never a historical fallback.
        var config = job.ConfigVersions.FirstOrDefault(v => v.Id == job.CurrentConfigVersionId)
            ?? throw new PromptGenerationRubricException(
                "The job's current configuration is missing. Open Edit Job and save and approve its rubric before generating a prompt.");
        if (!string.Equals(config.RubricApprovalStatus, "approved", StringComparison.OrdinalIgnoreCase))
            throw new PromptGenerationRubricException(
                "Approve the current rubric in Edit Job before generating a prompt. An older approved rubric will not be used.");

        var rubricCategories = ReadRubricCategories(config.RubricJson, out var rubricEnvelope);

        if (rubricCategories.Count == 0)
            throw new PromptGenerationRubricException(
                "The current rubric has no categories. Open Edit Job and save and approve a rubric before generating a prompt.");

        var mustHaves = new List<MustHaveDto>();
        if (rubricEnvelope is not null)
        {
            var hasMustHaveCategory = rubricEnvelope.Categories.Any(category =>
                RubricClassification.CategoryRequirementType(category.Name) == RubricRequirementTypes.MustHave);
            mustHaves = rubricEnvelope.Items
                .Where(item => RubricClassification.IsMustHave(
                    rubricEnvelope.Categories.FirstOrDefault(category => category.Id == item.CategoryId)?.Name,
                    item.RequirementType, hasMustHaveCategory))
                .OrderBy(item => item.Order)
                .Select(item => new MustHaveDto { Criterion = item.Text, Description = item.Text })
                .ToList();
        }
        else if (!string.IsNullOrEmpty(config.MustHavesJson))
        {
            var jsonOpts = new JsonSerializerOptions { PropertyNameCaseInsensitive = true };
            using var doc = JsonDocument.Parse(config.MustHavesJson);
            if (doc.RootElement.ValueKind == JsonValueKind.Array && doc.RootElement.GetArrayLength() > 0)
            {
                var first = doc.RootElement[0];
                if (first.ValueKind == JsonValueKind.String)
                {
                    // Flat string array: ["criterion1", "criterion2"]
                    mustHaves = doc.RootElement.EnumerateArray()
                        .Select(el => new MustHaveDto { Criterion = el.GetString() ?? "", Description = "" })
                        .ToList();
                }
                else
                {
                    // Object array: [{ criterion, description }]
                    mustHaves = JsonSerializer.Deserialize<List<MustHaveDto>>(config.MustHavesJson, jsonOpts) ?? [];
                }
            }
        }

        var desiredCriteria = rubricEnvelope is not null
            ? rubricEnvelope.Items
                .Where(item => item.RequirementType == RubricRequirementTypes.Desired)
                .OrderBy(item => item.Order)
                .Select(item => new DesiredCriteriaDto { Qualification = item.Text, Description = item.Text })
                .ToList()
            : JsonSerializer.Deserialize<List<DesiredCriteriaDto>>(config.DesiredCriteriaJson, new JsonSerializerOptions { PropertyNameCaseInsensitive = true }) ?? [];

        var targetScoringJson = BuildTargetScoringJsonTemplate(rubricCategories, mustHaves, desiredCriteria);

        // Build rubric context — identical structure to Stack A
        var rubricContext = new
        {
            jobConfigVersionId = config.Id,
            jobConfigVersionNumber = config.VersionNumber,
            jobTitle = job.Title,
            department = job.Department,
            organization = job.Organisation,
            rubricCategories = rubricCategories.Select(c => new
            {
                name = c.Name,
                weight = c.Weight,
                description = c.Description
            }),
            mustHaves = mustHaves.Select(mh => new
            {
                criterion = mh.Criterion,
                description = mh.Description
            }),
            desiredCriteria = desiredCriteria.Select(dc => new
            {
                qualification = dc.Qualification,
                description = dc.Description
            }),
            targetScoringJson
        };

        string promptText;
        string? metadataJson = null;
        var profile = _reasoningModels is null
            ? _profileProvider?.Current
              ?? new ScoringProfile(request.ModelId.Trim(), request.ReasoningLevel.Trim())
            : await _reasoningModels.ValidateAsync(
                request.ModelId,
                request.ReasoningLevel,
                ct);
        var instruction = _instructionRepo is null
            ? null
            : await _instructionRepo.GetActiveAsync(request.JobId, ct)
              ?? await _instructionRepo.GetActiveAsync(null, ct);
        var generationInstruction = (instruction?.InstructionText ?? DefaultGenerationInstruction)
            + "\n\n" + CurrentRubricInstruction;
        var generationProfile = instruction is null
            ? profile
            : _reasoningModels is null
                ? string.IsNullOrWhiteSpace(instruction.ModelId)
                    || string.IsNullOrWhiteSpace(instruction.ReasoningLevel)
                    ? profile
                    : new ScoringProfile(instruction.ModelId, instruction.ReasoningLevel)
                : await _reasoningModels.ResolveForExecutionAsync(
                    instruction.ModelId,
                    instruction.ReasoningLevel,
                    ct);

        if (_llmService != null)
        {
            // FR-034: Generate prompt from rubric using LLM
            var userPrompt = JsonSerializer.Serialize(rubricContext, new JsonSerializerOptions { WriteIndented = true });

            promptText = await _llmService.SendPromptAsync(
                generationInstruction,
                userPrompt,
                generationProfile,
                ct);
            if (promptText is null)
                promptText = await _llmService.SendPromptAsync(
                    generationInstruction,
                    userPrompt,
                    ct);
            metadataJson = JsonSerializer.Serialize(new
            {
                GeneratedBy = "llm",
                Source = "AWR_SEQ_API",
                GeneratedAt = DateTime.UtcNow,
                JobConfigVersionId = config.Id,
                JobConfigVersionNumber = config.VersionNumber,
                GenerationInstructionVersionId = instruction?.Id,
                GenerationInstructionScope = instruction?.JobId is null ? "system" : "job",
                ModelId = generationProfile.ModelId,
                ReasoningLevel = generationProfile.ReasoningLevel
            });
        }
        else
        {
            // Fallback — matches Stack A generateFallbackPrompt()
            promptText = GenerateFallbackPrompt(job, rubricCategories, mustHaves, desiredCriteria);
            metadataJson = JsonSerializer.Serialize(new
            {
                GeneratedBy = "fallback",
                Reason = "LLM service not available",
                GeneratedAt = DateTime.UtcNow,
                JobConfigVersionId = config.Id,
                JobConfigVersionNumber = config.VersionNumber,
                GenerationInstructionVersionId = instruction?.Id,
                GenerationInstructionScope = instruction?.JobId is null ? "system" : "job",
                ModelId = generationProfile.ModelId,
                ReasoningLevel = generationProfile.ReasoningLevel
            });
        }

        promptText = AppendStableOutputContract(promptText, targetScoringJson, mustHaves.Count, desiredCriteria.Count);
        metadataJson = ScoringPromptRubricBinding.BindMetadata(metadataJson, config);

        var existing = await _promptRepo.GetByJobIdAsync(request.JobId, ct);
        var maxVersion = existing.Any() ? existing.Max(p => p.VersionNumber) : 0;

        var prompt = new ScoringPrompt
        {
            JobId = request.JobId,
            VersionNumber = maxVersion + 1,
            PromptText = promptText,
            Status = "draft",
            Author = request.Author,
            Source = "generated",
            GenerationMetadataJson = metadataJson,
            GenerationInstructionVersionId = instruction?.Id,
            ModelId = profile.ModelId,
            ReasoningLevel = profile.ReasoningLevel
        };

        await _promptRepo.AddAsync(prompt, ct);
        return prompt;
    }

    // Matches Stack A generateFallbackPrompt() in server/routes/prompts.ts
    private static string GenerateFallbackPrompt(
        Job job,
        List<RubricCategoryDto> rubricCategories,
        List<MustHaveDto> mustHaves,
        List<DesiredCriteriaDto> desiredCriteria)
    {
        var categories = string.Join("\n",
            rubricCategories.Select(c => $"- {c.Name} (weight: {c.Weight * 100:F0}%): {c.Description}"));

        var mustHaveLines = mustHaves.Count > 0
            ? string.Join("\n", mustHaves.Select(mh => $"- {mh.Criterion}: {mh.Description}"))
            : "None specified";

        var desiredLines = desiredCriteria.Count > 0
            ? string.Join("\n", desiredCriteria.Select(dc => $"- {dc.Qualification}: {dc.Description}"))
            : "None specified";

        return $"""
            You are evaluating a candidate for the position of "{job.Title}" in the {job.Department} department at {job.Organisation}.

            ## Scoring Categories
            {categories}

            ## Must-Have Criteria (Pass/Fail)
            {mustHaveLines}

            ## Desired Qualifications
            {desiredLines}

            ## Instructions
            1. Extract the candidate's full name from the application documents and include it in candidate_name
            2. Score each category from 0-100 based on evidence from the candidate's documents
            3. For each must-have criterion, determine PASS or FAIL with justification
            4. Note any desired qualifications that are met
            5. Provide specific evidence citations from the documents
            6. Calculate a weighted overall score
            7. Provide improvement recommendations

            Respond with your evaluation as complete and valid JSON.
            """;
    }

    private static string BuildTargetScoringJsonTemplate(
        List<RubricCategoryDto> rubricCategories,
        List<MustHaveDto> mustHaves,
        List<DesiredCriteriaDto> desiredCriteria)
    {
        var template = new
        {
            candidate_name = "",
            overall_score = 0,
            category_scores = rubricCategories.Select(c => new
            {
                name = c.Name,
                weight = c.Weight,
                description = c.Description,
                score = 0,
                evidence = Array.Empty<string>()
            }),
            must_have_requirements = new
            {
                passed = false,
                recommendation = "",
                missing_criteria = Array.Empty<string>(),
                details = new
                {
                    entries = mustHaves.Select(mh => new
                    {
                        criterion = mh.Criterion,
                        description = mh.Description,
                        passed = false,
                        evidence = ""
                    })
                }
            },
            desired_criteria = desiredCriteria.Select(dc => new
            {
                qualification = dc.Qualification,
                description = dc.Description,
                met = false,
                evidence = ""
            }),
            summary_notes = "",
            improvement_tips = Array.Empty<string>()
        };

        return JsonSerializer.Serialize(template, new JsonSerializerOptions { WriteIndented = true });
    }

    private static string AppendStableOutputContract(
        string promptText, string targetScoringJson, int mustHaveCount, int desiredCount)
    {
        return $"""
            {promptText.TrimEnd()}

            {ScoringPromptContract.CalculationHeading}
            This contract and the target template below override any conflicting instructions above.
            Calculation and eligibility rules must use only the current rubric in the target template below.
            - Calculate the weighted overall score using only the listed category scores and weights.
            - There are exactly {mustHaveCount} must-have eligibility gates: only the criteria in must_have_requirements.details.entries.
            - There are exactly {desiredCount} desired qualifications: only the qualifications in desired_criteria.
            - Desired qualifications must never be treated as must-have eligibility gates or included in must-have counts, denominators, or missing_criteria.
            - Determine must_have_requirements.passed only from the listed must-have entries, not from category names, descriptions, or earlier examples.
            - If there are no must-have entries, set must_have_requirements.passed to true and missing_criteria to [].
            - Do not restore removed criteria, move desired qualifications into must-have entries, or infer additional gates.

            ## Output Contract (Mandatory)
            Return exactly one JSON object that matches the target template below.
            - Keep all top-level keys and nested keys exactly as provided.
            - Keep rubric category names and weights exactly as provided.
            - Keep must-have and desired arrays exactly as provided, including empty arrays; do not add, remove, or reclassify criteria.
            - Set candidate_name to the candidate's full name when it can be identified from the documents.
            - Populate score, evidence, pass/fail flags, notes, and tips from candidate evidence.
            - Do not add, remove, or rename keys.
            - Do not wrap the JSON in markdown code fences.

            {ScoringPromptContract.TemplateHeading}
            {targetScoringJson}
            """;
    }

    private static List<RubricCategoryDto> ReadRubricCategories(
        string? rubricJson,
        out RubricEnvelopeModel? envelope)
    {
        envelope = null;
        if (string.IsNullOrWhiteSpace(rubricJson))
            return [];

        var options = new JsonSerializerOptions { PropertyNameCaseInsensitive = true };

        using var doc = JsonDocument.Parse(rubricJson);
        if (doc.RootElement.ValueKind == JsonValueKind.Object
            && TryGetPropertyIgnoreCase(doc.RootElement, "categories", out var categoriesElement)
            && (!TryGetPropertyIgnoreCase(doc.RootElement, "schemaVersion", out var schemaVersion)
                || string.Equals(schemaVersion.GetString(), RubricSchemaVersions.RubricV2, StringComparison.OrdinalIgnoreCase)))
        {
            if (schemaVersion.ValueKind == JsonValueKind.String)
            {
                envelope = JsonSerializer.Deserialize<RubricEnvelopeModel>(rubricJson, options)
                    ?? throw new JsonException("Job rubric envelope is required.");
                foreach (var item in envelope.Items)
                {
                    var category = envelope.Categories.FirstOrDefault(candidate => candidate.Id == item.CategoryId);
                    item.RequirementType = RubricClassification.EffectiveRequirementType(category?.Name, item.RequirementType);
                }
                var adapter = new LegacyRubricAdapter(new RubricOrderNormalizer());
                return adapter.ProjectLegacyCategories(envelope)
                    .Select(category => new RubricCategoryDto
                    {
                        Name = category.Name,
                        Weight = category.Weight,
                        Description = category.Description ?? string.Empty,
                    })
                    .ToList();
            }

            return JsonSerializer.Deserialize<List<RubricCategoryDto>>(categoriesElement.GetRawText(), options) ?? [];
        }

        return JsonSerializer.Deserialize<List<RubricCategoryDto>>(rubricJson, options) ?? [];
    }

    private static bool TryGetPropertyIgnoreCase(JsonElement element, string propertyName, out JsonElement value)
    {
        foreach (var property in element.EnumerateObject())
        {
            if (string.Equals(property.Name, propertyName, StringComparison.OrdinalIgnoreCase))
            {
                value = property.Value;
                return true;
            }
        }

        value = default;
        return false;
    }

    // DTOs for deserializing JSON stored in JobConfigVersion
    // Use classes (not positional records) so System.Text.Json ignores extra fields like "id"
    private class RubricCategoryDto
    {
        public string Name { get; set; } = "";
        public string Description { get; set; } = "";
        public double Weight { get; set; }
    }

    private class MustHaveDto
    {
        public string Criterion { get; set; } = "";
        public string Description { get; set; } = "";
    }

    private class DesiredCriteriaDto
    {
        public string Qualification { get; set; } = "";
        public string Description { get; set; } = "";
    }
}

public sealed class PromptGenerationRubricException(string message) : InvalidOperationException(message);
