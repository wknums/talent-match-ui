using System.Text.Json;
using FluentAssertions;
using Moq;
using TalentMatch.Application.Common.Interfaces;
using TalentMatch.Application.Prompts.Commands;
using TalentMatch.Domain.Entities;
using TalentMatch.Domain.Interfaces;

namespace TalentMatch.Application.Tests;

public class GeneratePromptCommandTests
{
    private readonly Mock<IScoringPromptRepository> _promptRepoMock = new();
    private readonly Mock<IJobRepository> _jobRepoMock = new();

    [Fact]
    public async Task Handle_FallbackPrompt_AppendsRubricDerivedTargetJsonTemplate()
    {
        var job = BuildJobWithApprovedConfig(
            rubricJson: """
            [
              { "name": "Technical Skills", "weight": 0.6, "description": "Core technical match" },
              { "name": "Communication", "weight": 0.4, "description": "Clear communication" }
            ]
            """,
            mustHavesJson: """
            [
              { "criterion": "3+ years C#", "description": "Professional C# experience" },
              { "criterion": "Cloud exposure", "description": "Worked with Azure or AWS" }
            ]
            """,
            desiredCriteriaJson: """
            [
              { "qualification": "Mentoring", "description": "Mentored engineers" }
            ]
            """);

        ScoringPrompt? savedPrompt = null;
        _jobRepoMock.Setup(r => r.GetByIdAsync("job-1", It.IsAny<CancellationToken>())).ReturnsAsync(job);
        _promptRepoMock.Setup(r => r.GetByJobIdAsync("job-1", It.IsAny<CancellationToken>())).ReturnsAsync(Array.Empty<ScoringPrompt>());
        _promptRepoMock.Setup(r => r.AddAsync(It.IsAny<ScoringPrompt>(), It.IsAny<CancellationToken>()))
            .Callback<ScoringPrompt, CancellationToken>((p, _) => savedPrompt = p)
            .Returns(Task.CompletedTask);

        var handler = new GeneratePromptCommandHandler(_promptRepoMock.Object, _jobRepoMock.Object, llmService: null);

        var result = await handler.Handle(new GeneratePromptCommand("job-1", "author-1"), CancellationToken.None);

        result.Should().NotBeNull();
        savedPrompt.Should().NotBeNull();
        savedPrompt!.PromptText.Should().Contain("## Output Contract (Mandatory)");

        using var templateDoc = JsonDocument.Parse(ExtractTemplateJson(savedPrompt.PromptText));
        var root = templateDoc.RootElement;

        root.TryGetProperty("candidate_name", out var candidateName).Should().BeTrue();
        candidateName.ValueKind.Should().Be(JsonValueKind.String);
        root.GetProperty("category_scores").GetArrayLength().Should().Be(2);
        root.GetProperty("category_scores").EnumerateArray().Select(x => x.GetProperty("name").GetString())
            .Should().BeEquivalentTo(new[] { "Technical Skills", "Communication" });

        foreach (var category in root.GetProperty("category_scores").EnumerateArray())
        {
            category.TryGetProperty("score", out _).Should().BeTrue();
            category.GetProperty("evidence").ValueKind.Should().Be(JsonValueKind.Array);
        }

        var entries = root.GetProperty("must_have_requirements")
            .GetProperty("details")
            .GetProperty("entries");
        entries.GetArrayLength().Should().Be(2);

        root.GetProperty("desired_criteria").GetArrayLength().Should().Be(1);
        root.TryGetProperty("overall_score", out _).Should().BeTrue();
        root.TryGetProperty("improvement_tips", out _).Should().BeTrue();
    }

    [Fact]
    public async Task Handle_UsesApprovedRubricVersion_WhenNewerDraftExists()
    {
        var approvedConfig = new JobConfigVersion
        {
            VersionNumber = 1,
            RubricApprovalStatus = "approved",
            RubricJson = """
            [
              { "name": "Approved Category", "weight": 1.0, "description": "Approved rubric" }
            ]
            """
        };

        var draftConfig = new JobConfigVersion
        {
            VersionNumber = 2,
            RubricApprovalStatus = "draft",
            RubricJson = """
            [
              { "name": "Draft Category", "weight": 1.0, "description": "Draft rubric" }
            ]
            """
        };

        var job = new Job
        {
            Id = "job-1",
            Title = "Software Engineer",
            Department = "Engineering",
            Organisation = "TechCo",
            ConfigVersions = new List<JobConfigVersion> { approvedConfig, draftConfig }
        };

        ScoringPrompt? savedPrompt = null;
        _jobRepoMock.Setup(r => r.GetByIdAsync("job-1", It.IsAny<CancellationToken>())).ReturnsAsync(job);
        _promptRepoMock.Setup(r => r.GetByJobIdAsync("job-1", It.IsAny<CancellationToken>())).ReturnsAsync(Array.Empty<ScoringPrompt>());
        _promptRepoMock.Setup(r => r.AddAsync(It.IsAny<ScoringPrompt>(), It.IsAny<CancellationToken>()))
            .Callback<ScoringPrompt, CancellationToken>((p, _) => savedPrompt = p)
            .Returns(Task.CompletedTask);

        var handler = new GeneratePromptCommandHandler(_promptRepoMock.Object, _jobRepoMock.Object, llmService: null);

        await handler.Handle(new GeneratePromptCommand("job-1", "author-1"), CancellationToken.None);

        savedPrompt.Should().NotBeNull();
        using var templateDoc = JsonDocument.Parse(ExtractTemplateJson(savedPrompt!.PromptText));
        var categoryNames = templateDoc.RootElement.GetProperty("category_scores")
            .EnumerateArray()
            .Select(x => x.GetProperty("name").GetString())
            .ToList();

        categoryNames.Should().ContainSingle("Approved Category");
        categoryNames.Should().NotContain("Draft Category");
    }

    [Fact]
    public async Task Handle_FallsBackToLatestRubric_WhenNoApprovedVersionExists()
    {
        var legacyConfigV1 = new JobConfigVersion
        {
            VersionNumber = 1,
            RubricApprovalStatus = "draft",
            RubricJson = """
            [
              { "name": "Legacy V1", "weight": 1.0, "description": "Older rubric" }
            ]
            """
        };

        var legacyConfigV2 = new JobConfigVersion
        {
            VersionNumber = 2,
            RubricApprovalStatus = "draft",
            RubricJson = """
            [
              { "name": "Legacy V2", "weight": 1.0, "description": "Latest legacy rubric" }
            ]
            """
        };

        var job = new Job
        {
            Id = "job-1",
            Title = "Software Engineer",
            Department = "Engineering",
            Organisation = "TechCo",
            ConfigVersions = new List<JobConfigVersion> { legacyConfigV1, legacyConfigV2 }
        };

        ScoringPrompt? savedPrompt = null;
        _jobRepoMock.Setup(r => r.GetByIdAsync("job-1", It.IsAny<CancellationToken>())).ReturnsAsync(job);
        _promptRepoMock.Setup(r => r.GetByJobIdAsync("job-1", It.IsAny<CancellationToken>())).ReturnsAsync(Array.Empty<ScoringPrompt>());
        _promptRepoMock.Setup(r => r.AddAsync(It.IsAny<ScoringPrompt>(), It.IsAny<CancellationToken>()))
            .Callback<ScoringPrompt, CancellationToken>((p, _) => savedPrompt = p)
            .Returns(Task.CompletedTask);

        var handler = new GeneratePromptCommandHandler(_promptRepoMock.Object, _jobRepoMock.Object, llmService: null);

        await handler.Handle(new GeneratePromptCommand("job-1", "author-1"), CancellationToken.None);

        savedPrompt.Should().NotBeNull();
        using var templateDoc = JsonDocument.Parse(ExtractTemplateJson(savedPrompt!.PromptText));
        var categoryNames = templateDoc.RootElement.GetProperty("category_scores")
            .EnumerateArray()
            .Select(x => x.GetProperty("name").GetString())
            .ToList();

        categoryNames.Should().ContainSingle("Legacy V2");
        categoryNames.Should().NotContain("Legacy V1");
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Handle_AfterApprovedItemizedEdit_UsesCurrentItemsInsteadOfExtractionSnapshots(bool useLlm)
    {
        var job = BuildJobWithApprovedConfig(
            """[{"name":"Original rubric","weight":1,"description":"Original requirement"}]""",
            "[]",
            "[]");
        var editedConfig = new JobConfigVersion
        {
            VersionNumber = 2,
            RubricApprovalStatus = "approved",
            RubricJson = """
            {
              "schemaVersion": "rubric-v2",
              "categories": [
                { "id": "delivery", "name": "Delivery", "weight": 0.4, "description": "Removed responsibility", "order": 1 },
                { "id": "technical", "name": "Technical", "weight": 0.6, "description": "Original requirement", "order": 0 }
              ],
              "items": [
                { "id": "responsibility", "categoryId": "technical", "text": "Lead incident response", "requirementType": "responsibility", "order": 2, "sourceText": "Removed responsibility" },
                { "id": "other", "categoryId": "technical", "text": "Support distributed teams", "requirementType": "other", "order": 3 },
                { "id": "desired", "categoryId": "technical", "text": "Kubernetes certification", "requirementType": "desired", "order": 1, "sourceText": "Outdated certification" },
                { "id": "must", "categoryId": "technical", "text": "Expert PostgreSQL", "requirementType": "must_have", "order": 0, "sourceText": "Original requirement" },
                { "id": "experience", "categoryId": "delivery", "text": "Five years delivering services", "requirementType": "experience", "order": 0 }
              ]
            }
            """,
            MustHavesJson = """[{"criterion":"Original requirement","description":"Original requirement"}]""",
            DesiredCriteriaJson = """[{"qualification":"Outdated certification","description":"Outdated certification"}]"""
        };
        var draftConfig = new JobConfigVersion
        {
            VersionNumber = 3,
            RubricApprovalStatus = "draft",
            RubricJson = """[{"name":"Unapproved category","weight":1,"description":"Unapproved requirement"}]"""
        };
        job.ConfigVersions = [draftConfig, editedConfig, job.ConfigVersions.Single()];
        job.CurrentConfigVersionId = draftConfig.Id;

        string? capturedContext = null;
        var llm = new Mock<ILlmProxyService>();
        llm.Setup(service => service.SendPromptAsync(
                It.IsAny<string>(), It.IsAny<string>(), It.IsAny<ScoringProfile>(), It.IsAny<CancellationToken>()))
            .Callback<string, string, ScoringProfile, CancellationToken>((_, context, _, _) => capturedContext = context)
            .ReturnsAsync("Generated prompt");
        _jobRepoMock.Setup(repo => repo.GetByIdAsync(job.Id, It.IsAny<CancellationToken>())).ReturnsAsync(job);
        _promptRepoMock.Setup(repo => repo.GetByJobIdAsync(job.Id, It.IsAny<CancellationToken>())).ReturnsAsync([]);
        _promptRepoMock.Setup(repo => repo.AddAsync(It.IsAny<ScoringPrompt>(), It.IsAny<CancellationToken>()))
            .Returns(Task.CompletedTask);
        var handler = new GeneratePromptCommandHandler(
            _promptRepoMock.Object, _jobRepoMock.Object, useLlm ? llm.Object : null);

        var result = await handler.Handle(new GeneratePromptCommand(job.Id, "author-1"), CancellationToken.None);

        using var template = JsonDocument.Parse(ExtractTemplateJson(result.PromptText));
        var categories = template.RootElement.GetProperty("category_scores");
        categories.EnumerateArray().Select(category => category.GetProperty("name").GetString())
            .Should().Equal("Technical", "Delivery");
        categories[0].GetProperty("weight").GetDouble().Should().Be(0.6);
        categories[0].GetProperty("description").GetString().Should().Be(
            "Expert PostgreSQL; Kubernetes certification; Lead incident response; Support distributed teams");
        categories[1].GetProperty("description").GetString().Should().Be("Five years delivering services");
        template.RootElement.GetProperty("must_have_requirements").GetProperty("details").GetProperty("entries")
            .EnumerateArray().Select(entry => entry.GetProperty("criterion").GetString())
            .Should().BeEquivalentTo("Expert PostgreSQL", "Five years delivering services");
        template.RootElement.GetProperty("desired_criteria")[0].GetProperty("qualification").GetString()
            .Should().Be("Kubernetes certification");
        result.PromptText.Should().NotContain("Original requirement").And.NotContain("Removed responsibility")
            .And.NotContain("Outdated certification").And.NotContain("Unapproved");
        if (useLlm)
        {
            capturedContext.Should().NotBeNull();
            capturedContext.Should().Contain("Lead incident response").And.Contain("Expert PostgreSQL")
                .And.Contain("Support distributed teams").And.NotContain("Original requirement")
                .And.NotContain("Removed responsibility").And.NotContain("Outdated certification")
                .And.NotContain("Unapproved");
        }
    }

    [Fact]
    public async Task Handle_ApprovedItemizedRubricWithAllItemsRemoved_DoesNotRestoreOldRequirements()
    {
        var job = BuildJobWithApprovedConfig(
            """
            {
              "schemaVersion": "rubric-v2",
              "categories": [
                { "id": "technical", "name": "Technical", "weight": 1, "description": "Deleted requirement", "order": 0 }
              ],
              "items": []
            }
            """,
            """[{"criterion":"Deleted requirement","description":"Deleted requirement"}]""",
            """[{"qualification":"Deleted qualification","description":"Deleted qualification"}]""");
        _jobRepoMock.Setup(repo => repo.GetByIdAsync(job.Id, It.IsAny<CancellationToken>())).ReturnsAsync(job);
        _promptRepoMock.Setup(repo => repo.GetByJobIdAsync(job.Id, It.IsAny<CancellationToken>())).ReturnsAsync([]);
        _promptRepoMock.Setup(repo => repo.AddAsync(It.IsAny<ScoringPrompt>(), It.IsAny<CancellationToken>()))
            .Returns(Task.CompletedTask);
        var handler = new GeneratePromptCommandHandler(_promptRepoMock.Object, _jobRepoMock.Object);

        var result = await handler.Handle(new GeneratePromptCommand(job.Id, "author-1"), CancellationToken.None);

        result.PromptText.Should().NotContain("Deleted requirement").And.NotContain("Deleted qualification");
        using var template = JsonDocument.Parse(ExtractTemplateJson(result.PromptText));
        template.RootElement.GetProperty("category_scores")[0].GetProperty("description").GetString().Should().BeEmpty();
        template.RootElement.GetProperty("must_have_requirements").GetProperty("details").GetProperty("entries")
            .GetArrayLength().Should().Be(0);
        template.RootElement.GetProperty("desired_criteria").GetArrayLength().Should().Be(0);
    }

    [Fact]
    public async Task Handle_LlmGeneratedPrompt_StillAppendsStableOutputContract()
    {
        var job = BuildJobWithApprovedConfig(
            rubricJson: """
            [
              { "name": "Delivery", "weight": 1.0, "description": "Delivery fit" }
            ]
            """,
            mustHavesJson: "[]",
            desiredCriteriaJson: "[]");

        var llmMock = new Mock<ILlmProxyService>();
        string? capturedUserPrompt = null;
        llmMock.Setup(s => s.SendPromptAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<CancellationToken>()))
            .Callback<string, string, CancellationToken>((_, userPrompt, _) => capturedUserPrompt = userPrompt)
            .ReturnsAsync("Generated by LLM");

        _jobRepoMock.Setup(r => r.GetByIdAsync("job-1", It.IsAny<CancellationToken>())).ReturnsAsync(job);
        _promptRepoMock.Setup(r => r.GetByJobIdAsync("job-1", It.IsAny<CancellationToken>())).ReturnsAsync(Array.Empty<ScoringPrompt>());
        _promptRepoMock.Setup(r => r.AddAsync(It.IsAny<ScoringPrompt>(), It.IsAny<CancellationToken>())).Returns(Task.CompletedTask);

        var handler = new GeneratePromptCommandHandler(_promptRepoMock.Object, _jobRepoMock.Object, llmMock.Object);

        var result = await handler.Handle(new GeneratePromptCommand("job-1", "author-1"), CancellationToken.None);

        result.PromptText.Should().Contain("Generated by LLM");
        result.PromptText.Should().Contain("## Output Contract (Mandatory)");
        capturedUserPrompt.Should().NotBeNull();
        capturedUserPrompt.Should().Contain("targetScoringJson");
        capturedUserPrompt.Should().Contain("candidate_name");
    }

    [Fact]
    public async Task Handle_RubricV2Config_UsesEnvelopeCategories()
    {
        var job = BuildJobWithApprovedConfig(
            rubricJson: """
            {
              "schemaVersion": "rubric-v2",
              "categories": [
                { "id": "cat-1", "name": "Technical Skills", "weight": 0.7, "description": "Core technical match", "order": 0 },
                { "id": "cat-2", "name": "Communication", "weight": 0.3, "description": "Clear communication", "order": 1 }
              ],
              "items": [
                { "id": "item-1", "categoryId": "cat-1", "text": "Expert SQL experience", "requirementType": "must_have", "order": 0, "sourceText": "Expert SQL experience", "sourceLocation": null, "sourceRequirementId": "req-1", "reviewStatus": "confirmed", "createdFrom": "extracted" }
              ]
            }
            """,
            mustHavesJson: """
            [
              { "criterion": "Expert SQL experience", "description": "Expert SQL experience" }
            ]
            """,
            desiredCriteriaJson: "[]");

        ScoringPrompt? savedPrompt = null;
        _jobRepoMock.Setup(r => r.GetByIdAsync("job-1", It.IsAny<CancellationToken>())).ReturnsAsync(job);
        _promptRepoMock.Setup(r => r.GetByJobIdAsync("job-1", It.IsAny<CancellationToken>())).ReturnsAsync(Array.Empty<ScoringPrompt>());
        _promptRepoMock.Setup(r => r.AddAsync(It.IsAny<ScoringPrompt>(), It.IsAny<CancellationToken>()))
            .Callback<ScoringPrompt, CancellationToken>((p, _) => savedPrompt = p)
            .Returns(Task.CompletedTask);

        var handler = new GeneratePromptCommandHandler(_promptRepoMock.Object, _jobRepoMock.Object, llmService: null);

        await handler.Handle(new GeneratePromptCommand("job-1", "author-1"), CancellationToken.None);

        using var templateDoc = JsonDocument.Parse(ExtractTemplateJson(savedPrompt!.PromptText));
        templateDoc.RootElement.GetProperty("category_scores")
            .EnumerateArray()
            .Select(item => item.GetProperty("name").GetString())
            .Should()
            .Equal("Technical Skills", "Communication");
    }

    [Fact]
    public async Task Handle_RubricV2Config_AcceptsPascalCaseEnvelopeProperties()
    {
        var job = BuildJobWithApprovedConfig(
            rubricJson: """
            {
              "SchemaVersion": "rubric-v2",
              "Categories": [
                { "Id": "cat-1", "Name": "Leadership", "Weight": 1.0, "Description": "Leadership capability", "Order": 0 }
              ],
              "Items": []
            }
            """,
            mustHavesJson: "[]",
            desiredCriteriaJson: "[]");

        ScoringPrompt? savedPrompt = null;
        _jobRepoMock.Setup(r => r.GetByIdAsync("job-1", It.IsAny<CancellationToken>())).ReturnsAsync(job);
        _promptRepoMock.Setup(r => r.GetByJobIdAsync("job-1", It.IsAny<CancellationToken>())).ReturnsAsync([]);
        _promptRepoMock.Setup(r => r.AddAsync(It.IsAny<ScoringPrompt>(), It.IsAny<CancellationToken>()))
            .Callback<ScoringPrompt, CancellationToken>((prompt, _) => savedPrompt = prompt)
            .Returns(Task.CompletedTask);

        var handler = new GeneratePromptCommandHandler(_promptRepoMock.Object, _jobRepoMock.Object);

        await handler.Handle(new GeneratePromptCommand("job-1", "author-1"), CancellationToken.None);

        using var templateDoc = JsonDocument.Parse(ExtractTemplateJson(savedPrompt!.PromptText));
        templateDoc.RootElement.GetProperty("category_scores")[0].GetProperty("name").GetString()
            .Should().Be("Leadership");
    }

    private static Job BuildJobWithApprovedConfig(string rubricJson, string mustHavesJson, string desiredCriteriaJson)
    {
        return new Job
        {
            Id = "job-1",
            Title = "Software Engineer",
            Department = "Engineering",
            Organisation = "TechCo",
            ConfigVersions = new List<JobConfigVersion>
            {
                new()
                {
                    VersionNumber = 1,
                    RubricApprovalStatus = "approved",
                    RubricJson = rubricJson,
                    MustHavesJson = mustHavesJson,
                    DesiredCriteriaJson = desiredCriteriaJson
                }
            }
        };
    }

    private static string ExtractTemplateJson(string promptText)
    {
        const string marker = "### Target JSON Template";
        var markerIndex = promptText.IndexOf(marker, StringComparison.Ordinal);
        markerIndex.Should().BeGreaterThanOrEqualTo(0);

        return promptText[(markerIndex + marker.Length)..].Trim();
    }
}
