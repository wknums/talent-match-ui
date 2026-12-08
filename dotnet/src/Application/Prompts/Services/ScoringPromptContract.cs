using System.Text.Json;
using TalentMatch.Domain.Entities;

namespace TalentMatch.Application.Prompts.Services;

public sealed class ScoringPromptContract
{
    public const string CalculationHeading = "## Calculation and Eligibility Contract (Mandatory)";
    public const string TemplateHeading = "### Target JSON Template";
    private readonly string[] _criteria;
    private readonly string[] _criterionText;
    private readonly RubricCategory[] _categories;

    private ScoringPromptContract(string[] criteria, RubricCategory[] categories)
    {
        _criterionText = criteria;
        _criteria = criteria.Select(Normalize).Order(StringComparer.Ordinal).ToArray();
        _categories = categories;
    }

    public static ScoringPromptContract? Read(string promptText)
    {
        var contractIndex = promptText.LastIndexOf(CalculationHeading, StringComparison.Ordinal);
        if (contractIndex < 0)
            return null;

        var templateIndex = promptText.LastIndexOf(TemplateHeading, StringComparison.Ordinal);
        if (templateIndex < contractIndex)
            throw InvalidPrompt();

        try
        {
            using var document = JsonDocument.Parse(promptText[(templateIndex + TemplateHeading.Length)..]);
            if (!TryReadEntries(document.RootElement, out var entries))
                throw InvalidPrompt();
            var criteria = new List<string>();
            foreach (var entry in entries.EnumerateArray())
            {
                if (!TryReadCriterion(entry, out var criterion))
                    throw InvalidPrompt();
                criteria.Add(criterion);
            }
            if (!TryReadCategories(document.RootElement, out var categories))
                throw InvalidPrompt();
            return new ScoringPromptContract(criteria.ToArray(), categories);
        }
        catch (JsonException ex)
        {
            throw new InvalidOperationException("The selected prompt's rubric contract is invalid. Regenerate or repair the prompt before scoring.", ex);
        }
    }

    public string ApplyTo(string resolvedPrompt) => $"""
        {resolvedPrompt}

        ## Execution Eligibility Contract
        The selected prompt's frozen must-have criteria below are the ONLY eligibility gates.
        They override the original job description, extraction text, category descriptions, and earlier examples.
        Do not promote experience, role responsibilities, or desired qualifications into additional gates.
        Return exactly these criteria, copying their text into must_have_requirements.details.entries.
        If this list is empty, return entries: [], passed: true, and missing_criteria: [].
        Mandatory criteria: {JsonSerializer.Serialize(_criterionText)}
        """;

    public void Validate(ScoringRun run)
    {
        using var categoryDocument = JsonDocument.Parse(run.CategoryScoresJson);
        var actualCategories = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
        if (categoryDocument.RootElement.ValueKind != JsonValueKind.Object)
            throw InvalidCategories();
        foreach (var property in categoryDocument.RootElement.EnumerateObject())
        {
            if (property.Value.ValueKind != JsonValueKind.Number
                || !actualCategories.TryAdd(property.Name, property.Value.GetDouble()))
                throw InvalidCategories();
        }
        if (actualCategories.Count != _categories.Length
            || _categories.Any(category => !actualCategories.ContainsKey(category.Name)))
            throw InvalidCategories();

        using var document = JsonDocument.Parse(run.MustHaveEvaluationJson);
        var root = document.RootElement;
        if (!TryReadEntries(root, out var entries))
            throw InvalidResponse();
        var actual = new List<string>();
        foreach (var entry in entries.EnumerateArray())
        {
            if (!TryReadCriterion(entry, out var criterion))
                throw InvalidResponse();
            actual.Add(Normalize(criterion));
        }
        if (!_criteria.SequenceEqual(actual.Order(StringComparer.Ordinal))
            || !root.TryGetProperty("passed", out var passed)
            || passed.ValueKind is not (JsonValueKind.True or JsonValueKind.False)
            || (_criteria.Length == 0 && !passed.GetBoolean()))
        {
            throw InvalidResponse();
        }
    }

    public bool Matches(
        IReadOnlyList<ScoringPromptRubricBinding.RubricWeight> categories,
        IReadOnlyList<string> criteria)
    {
        if (_categories.Length != categories.Count
            || !_criteria.SequenceEqual(criteria.Select(Normalize).Order(StringComparer.Ordinal)))
            return false;

        return categories.All(expected =>
            _categories.Any(actual =>
                string.Equals(actual.Name, expected.Name, StringComparison.OrdinalIgnoreCase)
                && Math.Abs(actual.Weight - expected.Weight) <= 0.000001d));
    }

    private static bool TryReadEntries(JsonElement root, out JsonElement entries)
    {
        entries = default;
        if (root.ValueKind != JsonValueKind.Object)
            return false;
        if (root.TryGetProperty("must_have_requirements", out var gate))
            root = gate;
        return root.ValueKind == JsonValueKind.Object
            && root.TryGetProperty("details", out var details)
            && details.ValueKind == JsonValueKind.Object
            && details.TryGetProperty("entries", out entries)
            && entries.ValueKind == JsonValueKind.Array;
    }

    private static bool TryReadCriterion(JsonElement entry, out string criterion)
    {
        criterion = "";
        if (entry.ValueKind != JsonValueKind.Object
            || !entry.TryGetProperty("criterion", out var value)
            || value.ValueKind != JsonValueKind.String
            || string.IsNullOrWhiteSpace(value.GetString()))
        {
            return false;
        }
        criterion = value.GetString()!;
        return Normalize(criterion).Length > 0;
    }

    private static bool TryReadCategories(JsonElement root, out RubricCategory[] categories)
    {
        categories = [];
        if (!TryGetPropertyCaseInsensitive(root, "category_scores", out var categoryScores)
            || categoryScores.ValueKind != JsonValueKind.Array)
            return false;

        var parsed = new List<RubricCategory>();
        foreach (var category in categoryScores.EnumerateArray())
        {
            if (category.ValueKind != JsonValueKind.Object
                || !TryGetPropertyCaseInsensitive(category, "name", out var name)
                || name.ValueKind != JsonValueKind.String
                || string.IsNullOrWhiteSpace(name.GetString())
                || !TryGetPropertyCaseInsensitive(category, "weight", out var weight)
                || weight.ValueKind != JsonValueKind.Number
                || !double.IsFinite(weight.GetDouble())
                || weight.GetDouble() < 0
                || weight.GetDouble() > 1)
                return false;
            parsed.Add(new RubricCategory(name.GetString()!, weight.GetDouble()));
        }

        if (parsed.Count == 0
            || parsed.Select(category => Normalize(category.Name)).Distinct(StringComparer.Ordinal).Count() != parsed.Count
            || Math.Abs(parsed.Sum(category => category.Weight) - 1d) > 0.0001d)
            return false;

        categories = parsed.ToArray();
        return true;
    }

    private static bool TryGetPropertyCaseInsensitive(JsonElement obj, string name, out JsonElement value)
    {
        foreach (var property in obj.EnumerateObject())
        {
            if (string.Equals(property.Name, name, StringComparison.OrdinalIgnoreCase))
            {
                value = property.Value;
                return true;
            }
        }
        value = default;
        return false;
    }

    private static string Normalize(string value)
        => string.Join(" ", value.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
            .TrimEnd('.').ToUpperInvariant();

    private sealed record RubricCategory(string Name, double Weight);

    private static InvalidOperationException InvalidPrompt()
        => new("The selected prompt's rubric contract is invalid. Regenerate or repair the prompt before scoring.");

    private static InvalidDataException InvalidCategories()
        => new("Scoring response categories do not match the selected prompt's frozen rubric.");

    private static InvalidDataException InvalidResponse()
        => new("Scoring response eligibility checks do not match the selected prompt's frozen must-have criteria.");
}
