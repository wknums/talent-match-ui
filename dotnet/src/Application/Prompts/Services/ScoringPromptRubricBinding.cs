using System.Text.Json;
using System.Text.Json.Nodes;
using TalentMatch.Application.Rubrics.Models;
using TalentMatch.Domain.Entities;
using TalentMatch.Domain.Interfaces;
using TalentMatch.Domain.Rubrics;

namespace TalentMatch.Application.Prompts.Services;

public sealed record ScoringPromptRubricBinding(
    string JobConfigVersionId,
    int JobConfigVersionNumber,
    string RubricJson,
    string MustHavesJson,
    string DesiredCriteriaJson)
{
    private const string BindingProperty = "rubricBinding";
    private const int BindingSchemaVersion = 1;
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    public static ScoringPromptRubricBinding? Read(ScoringPrompt prompt)
        => ReadMetadata(prompt.GenerationMetadataJson, prompt.VersionNumber);

    public static ScoringPromptRubricBinding? ReadMetadata(string? metadataJson, int promptVersionNumber)
    {
        if (string.IsNullOrWhiteSpace(metadataJson))
            return null;

        using var document = JsonDocument.Parse(metadataJson);
        if (document.RootElement.ValueKind != JsonValueKind.Object
            || !TryGetProperty(document.RootElement, BindingProperty, out var bindingElement))
            return null;

        if (bindingElement.ValueKind != JsonValueKind.Object
            || !TryGetProperty(bindingElement, "schemaVersion", out var schemaVersion)
            || schemaVersion.ValueKind != JsonValueKind.Number
            || schemaVersion.GetInt32() != BindingSchemaVersion)
        {
            throw InvalidBinding(promptVersionNumber);
        }

        var binding = JsonSerializer.Deserialize<ScoringPromptRubricBinding>(bindingElement.GetRawText(), JsonOptions);
        if (binding is null
            || string.IsNullOrWhiteSpace(binding.JobConfigVersionId)
            || binding.JobConfigVersionNumber <= 0
            || string.IsNullOrWhiteSpace(binding.RubricJson)
            || !TryGetCategories(binding.RubricJson, out var categories)
            || categories.Count == 0
            || categories.Any(category => string.IsNullOrWhiteSpace(category.Name)
                                          || !double.IsFinite(category.Weight)
                                          || category.Weight < 0
                                          || category.Weight > 1)
            || Math.Abs(categories.Sum(category => category.Weight) - 1d) > 0.0001d)
        {
            throw InvalidBinding(promptVersionNumber);
        }

        return binding;
    }

    public static ScoringPromptRubricBinding Require(ScoringPrompt prompt)
        => Read(prompt) ?? throw new InvalidOperationException(
            $"Prompt v{prompt.VersionNumber} is a legacy prompt without a verified rubric binding. "
            + "Generate or edit a new prompt version from the approved rubric before testing or production scoring.");

    public static bool MatchesApprovedConfig(
        ScoringPromptRubricBinding binding,
        string promptJobId,
        JobConfigVersion config)
        => config.Id == binding.JobConfigVersionId
           && config.JobId == promptJobId
           && config.VersionNumber == binding.JobConfigVersionNumber
           && string.Equals(config.RubricApprovalStatus, "approved", StringComparison.OrdinalIgnoreCase)
           && string.Equals(config.RubricJson, binding.RubricJson, StringComparison.Ordinal)
           && string.Equals(config.MustHavesJson, binding.MustHavesJson, StringComparison.Ordinal)
           && string.Equals(config.DesiredCriteriaJson, binding.DesiredCriteriaJson, StringComparison.Ordinal);

    public static async Task<JobConfigVersion> RequireApprovedConfigAsync(
        ScoringPrompt prompt,
        IJobRepository jobRepository,
        CancellationToken cancellationToken)
    {
        var binding = Require(prompt);
        ValidatePrompt(prompt, binding);
        var versions = await jobRepository.GetConfigVersionsAsync(prompt.JobId, cancellationToken);
        var config = versions.FirstOrDefault(version => version.Id == binding.JobConfigVersionId);
        if (config is null || !MatchesApprovedConfig(binding, prompt.JobId, config))
        {
            throw new InvalidOperationException(
                $"Prompt v{prompt.VersionNumber} is not bound to a verifiable approved rubric version. "
                + "Generate or edit a new prompt version from the approved rubric.");
        }

        return config;
    }

    public static string BindMetadata(string? existingMetadata, JobConfigVersion config)
    {
        var root = string.IsNullOrWhiteSpace(existingMetadata)
            ? new JsonObject()
            : JsonNode.Parse(existingMetadata) as JsonObject
              ?? throw new InvalidDataException("Prompt generation metadata must be a JSON object.");
        var existingBindingKey = root.Select(pair => pair.Key)
            .FirstOrDefault(key => string.Equals(key, BindingProperty, StringComparison.OrdinalIgnoreCase));
        if (existingBindingKey is not null)
            root.Remove(existingBindingKey);

        var binding = new ScoringPromptRubricBinding(
            config.Id,
            config.VersionNumber,
            config.RubricJson,
            config.MustHavesJson,
            config.DesiredCriteriaJson);
        var bindingNode = JsonSerializer.SerializeToNode(binding, JsonOptions)!.AsObject();
        bindingNode["schemaVersion"] = BindingSchemaVersion;
        root[BindingProperty] = bindingNode;
        return root.ToJsonString();
    }

    public static void ValidatePrompt(ScoringPrompt prompt, ScoringPromptRubricBinding binding)
    {
        var contract = ScoringPromptContract.Read(prompt.PromptText)
            ?? throw new InvalidOperationException(
                $"Prompt v{prompt.VersionNumber} does not contain a protected rubric output contract. "
                + "Generate or edit a new prompt version before testing or production scoring.");
        var expected = ReadRubric(binding);
        var expectedCategories = expected.Categories
            .Select(category => new RubricWeight(category.Name, category.Weight))
            .ToArray();
        if (!contract.Matches(expectedCategories, expected.MustHaves))
            throw new InvalidOperationException(
                $"Prompt v{prompt.VersionNumber} does not match its bound approved rubric. "
                + "Generate or edit a new prompt version before testing or production scoring.");
    }

    public static string AppendOutputContract(string promptText, ScoringPromptRubricBinding binding)
    {
        var rubric = ReadRubric(binding);
        var template = JsonSerializer.Serialize(new
        {
            candidate_name = "",
            overall_score = 0,
            category_scores = rubric.Categories.Select(category => new
            {
                name = category.Name,
                weight = category.Weight,
                description = category.Description,
                score = 0,
                evidence = Array.Empty<string>()
            }),
            must_have_requirements = new
            {
                passed = rubric.MustHaves.Count == 0,
                recommendation = "",
                missing_criteria = Array.Empty<string>(),
                details = new
                {
                    entries = rubric.MustHaves.Select(criterion => new
                    {
                        criterion,
                        description = criterion,
                        passed = false,
                        evidence = ""
                    })
                }
            },
            desired_criteria = rubric.DesiredCriteria.Select(criterion => new
            {
                qualification = criterion,
                description = criterion,
                met = false,
                evidence = ""
            }),
            summary_notes = "",
            improvement_tips = Array.Empty<string>()
        }, new JsonSerializerOptions { WriteIndented = true });

        return $"""
            {promptText.TrimEnd()}

            {ScoringPromptContract.CalculationHeading}
            This final rubric contract overrides all earlier rubric details, examples, calculations, and scoring templates.
            Score exactly the categories and weights in the target template. Calculate overall_score as the weighted average of all listed category scores. Do not use any other category weights.
            Evaluate exactly the must-have criteria in must_have_requirements.details.entries. Do not infer extra gates from experience, role context, job-description text, or examples.

            ## Output Contract (Mandatory)
            Return exactly one JSON object matching the target template below. Preserve category names and weights exactly. Do not add, remove, or rename categories or criteria.
            {ScoringPromptContract.TemplateHeading}
            {template}
            """;
    }

    public static IReadOnlyList<RubricWeight> GetWeights(ScoringPromptRubricBinding binding)
        => ReadRubric(binding).Categories
            .Select(category => new RubricWeight(category.Name, category.Weight))
            .ToArray();

    private static PromptRubricData ReadRubric(ScoringPromptRubricBinding binding)
    {
        var categories = new List<RubricCategory>();
        var mustHaves = new List<string>();
        var desiredCriteria = new List<string>();
        using var document = JsonDocument.Parse(binding.RubricJson);
        var options = new JsonSerializerOptions { PropertyNameCaseInsensitive = true };
        RubricEnvelopeModel? envelope = null;
        if (document.RootElement.ValueKind == JsonValueKind.Object
            && TryGetProperty(document.RootElement, "categories", out _)
            && TryGetProperty(document.RootElement, "schemaVersion", out var schemaVersion)
            && schemaVersion.ValueKind == JsonValueKind.String
            && string.Equals(schemaVersion.GetString(), RubricSchemaVersions.RubricV2, StringComparison.OrdinalIgnoreCase))
        {
            envelope = JsonSerializer.Deserialize<RubricEnvelopeModel>(binding.RubricJson, options)
                ?? throw new InvalidDataException("The bound rubric envelope could not be read.");
            var hasMustHaveCategory = envelope.Categories.Any(category =>
                RubricClassification.CategoryRequirementType(category.Name) == RubricRequirementTypes.MustHave);
            foreach (var category in envelope.Categories.OrderBy(category => category.Order))
            {
                var items = envelope.Items
                    .Where(item => item.CategoryId == category.Id)
                    .OrderBy(item => item.Order)
                    .ToList();
                var description = items.Count > 0
                    ? string.Join("; ", items.Select(item => item.Text))
                    : category.Description ?? string.Empty;
                categories.Add(new RubricCategory(category.Name, category.Weight, description));
                foreach (var item in items)
                {
                    if (RubricClassification.IsMustHave(category.Name, item.RequirementType, hasMustHaveCategory))
                        mustHaves.Add(item.Text);
                    else if (RubricClassification.EffectiveRequirementType(category.Name, item.RequirementType)
                             == RubricRequirementTypes.Desired)
                        desiredCriteria.Add(item.Text);
                }
            }
        }
        else
        {
            var legacyCategories = JsonSerializer.Deserialize<List<RubricCategory>>(binding.RubricJson, options) ?? [];
            categories.AddRange(legacyCategories);
            mustHaves.AddRange(ReadLegacyCriteria(binding.MustHavesJson, "criterion"));
            desiredCriteria.AddRange(ReadLegacyCriteria(binding.DesiredCriteriaJson, "qualification"));
        }

        if (categories.Count == 0)
            throw new InvalidDataException("The bound rubric has no scoring categories.");

        return new PromptRubricData(
            categories,
            mustHaves.Where(value => !string.IsNullOrWhiteSpace(value)).ToList(),
            desiredCriteria.Where(value => !string.IsNullOrWhiteSpace(value)).ToList());
    }

    private static IReadOnlyList<string> ReadLegacyCriteria(string? json, string primaryProperty)
    {
        if (string.IsNullOrWhiteSpace(json))
            return [];
        using var document = JsonDocument.Parse(json);
        if (document.RootElement.ValueKind != JsonValueKind.Array)
            throw new InvalidDataException("Bound legacy rubric criteria must be a JSON array.");
        var result = new List<string>();
        foreach (var item in document.RootElement.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.String)
            {
                result.Add(item.GetString() ?? string.Empty);
                continue;
            }
            if (item.ValueKind != JsonValueKind.Object
                || !TryGetProperty(item, primaryProperty, out var text)
                || text.ValueKind != JsonValueKind.String)
                throw new InvalidDataException("Bound legacy rubric criteria contain an invalid entry.");
            result.Add(text.GetString() ?? string.Empty);
        }
        return result;
    }

    private static bool TryGetCategories(string rubricJson, out IReadOnlyList<RubricCategory> categories)
    {
        try
        {
            using var document = JsonDocument.Parse(rubricJson);
            categories = document.RootElement.ValueKind == JsonValueKind.Object
                && TryGetProperty(document.RootElement, "categories", out var categoryArray)
                ? JsonSerializer.Deserialize<List<RubricCategory>>(categoryArray.GetRawText(), JsonOptions) ?? []
                : JsonSerializer.Deserialize<List<RubricCategory>>(rubricJson, JsonOptions) ?? [];
            return true;
        }
        catch (JsonException)
        {
            categories = [];
            return false;
        }
    }

    private static bool TryGetProperty(JsonElement element, string propertyName, out JsonElement value)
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

    private static InvalidOperationException InvalidBinding(int promptVersionNumber)
        => new($"Prompt v{promptVersionNumber} has an invalid rubric binding. Generate or edit a new prompt version.");

    private sealed record PromptRubricData(
        IReadOnlyList<RubricCategory> Categories,
        IReadOnlyList<string> MustHaves,
        IReadOnlyList<string> DesiredCriteria);

    private sealed class RubricCategory
    {
        public string Name { get; set; } = string.Empty;
        public double Weight { get; set; }
        public string Description { get; set; } = string.Empty;

        public RubricCategory() { }
        public RubricCategory(string name, double weight, string? description)
        {
            Name = name;
            Weight = weight;
            Description = description ?? string.Empty;
        }
    }

    public sealed record RubricWeight(string Name, double Weight);
}
