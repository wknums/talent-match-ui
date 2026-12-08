namespace TalentMatch.Domain.Rubrics;

public static class RubricClassification
{
    public static string? CategoryRequirementType(string? categoryName)
    {
        var tokens = string.Concat((categoryName ?? "").Select(character =>
                char.IsLetterOrDigit(character) ? char.ToLowerInvariant(character) : ' '))
            .Split(' ', StringSplitOptions.RemoveEmptyEntries);
        var words = string.Join(" ", tokens);
        var desired = tokens.Contains("desired")
            || tokens.Contains("preferred")
            || tokens.Contains("optional")
            || words.Contains("nice to have", StringComparison.Ordinal);
        var mustHave = words.Contains("must have", StringComparison.Ordinal)
            || tokens.Contains("mandatory")
            || words.Contains("minimum requirement", StringComparison.Ordinal)
            || words == "required"
            || words.StartsWith("required ", StringComparison.Ordinal);
        return desired == mustHave ? null : desired ? "desired" : "must_have";
    }

    public static string EffectiveRequirementType(string? categoryName, string requirementType)
    {
        // An explicit downgrade or placement in a desired category must not restore an old gate.
        return CategoryRequirementType(categoryName) == "desired" ? "desired" : requirementType;
    }

    public static bool IsMustHave(string? categoryName, string requirementType, bool hasMustHaveCategory)
        => EffectiveRequirementType(categoryName, requirementType) == "must_have"
            && (!hasMustHaveCategory || CategoryRequirementType(categoryName) == "must_have");
}
