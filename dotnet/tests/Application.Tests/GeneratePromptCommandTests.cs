using System.Text.Json;
using FluentAssertions;
using Moq;
using TalentMatch.Application.Common.Interfaces;
using TalentMatch.Application.Jobs.Commands;
using TalentMatch.Application.Jobs.Queries;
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
    public async Task Handle_CurrentDraft_RejectsGenerationInsteadOfUsingOlderApprovedRubric()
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
            CurrentConfigVersionId = draftConfig.Id,
            ConfigVersions = new List<JobConfigVersion> { approvedConfig, draftConfig }
        };

        ScoringPrompt? savedPrompt = null;
        _jobRepoMock.Setup(r => r.GetByIdAsync("job-1", It.IsAny<CancellationToken>())).ReturnsAsync(job);
        _promptRepoMock.Setup(r => r.GetByJobIdAsync("job-1", It.IsAny<CancellationToken>())).ReturnsAsync(Array.Empty<ScoringPrompt>());
        _promptRepoMock.Setup(r => r.AddAsync(It.IsAny<ScoringPrompt>(), It.IsAny<CancellationToken>()))
            .Callback<ScoringPrompt, CancellationToken>((p, _) => savedPrompt = p)
            .Returns(Task.CompletedTask);

        var handler = new GeneratePromptCommandHandler(_promptRepoMock.Object, _jobRepoMock.Object, llmService: null);

        var act = () => handler.Handle(new GeneratePromptCommand("job-1", "author-1"), CancellationToken.None);

        await act.Should().ThrowAsync<InvalidOperationException>().WithMessage("*Approve*current rubric*");
        savedPrompt.Should().BeNull();
    }

    [Fact]
    public async Task Handle_WithoutCurrentConfig_RejectsGenerationInsteadOfSearchingHistory()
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

        var act = () => handler.Handle(new GeneratePromptCommand("job-1", "author-1"), CancellationToken.None);

        await act.Should().ThrowAsync<InvalidOperationException>().WithMessage("*current configuration*");
        savedPrompt.Should().BeNull();
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Handle_AfterApprovedItemizedEdit_UsesEditedItemsInsteadOfExtractionSnapshots(bool useLlm)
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
                { "id": "desired", "categoryId": "technical", "text": "Kubernetes certification", "requirementType": "desired", "order": 1, "sourceText": "Outdated certification" },
                { "id": "must", "categoryId": "technical", "text": "Expert PostgreSQL", "requirementType": "must_have", "order": 0, "sourceText": "Original requirement" },
                { "id": "experience", "categoryId": "delivery", "text": "Five years delivering services", "requirementType": "experience", "order": 0 }
              ]
            }
            """,
            MustHavesJson = """[{"criterion":"Original requirement","description":"Original requirement"}]""",
            DesiredCriteriaJson = """[{"qualification":"Outdated certification","description":"Outdated certification"}]"""
        };
        var newerDraft = new JobConfigVersion
        {
            VersionNumber = 3,
            RubricApprovalStatus = "draft",
            RubricJson = """[{"name":"Unapproved category","weight":1,"description":"Unapproved requirement"}]"""
        };
        job.ConfigVersions = [newerDraft, editedConfig, job.ConfigVersions.Single()];
        job.CurrentConfigVersionId = editedConfig.Id;

        string? llmContext = null;
        var llm = new Mock<ILlmProxyService>();
        llm.Setup(service => service.SendPromptAsync(
                It.IsAny<string>(), It.IsAny<string>(), It.IsAny<ScoringProfile>(), It.IsAny<CancellationToken>()))
            .Callback<string, string, ScoringProfile, CancellationToken>((_, context, _, _) => llmContext = context)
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
            "Expert PostgreSQL; Kubernetes certification; Lead incident response");
        categories[1].GetProperty("description").GetString().Should().Be("Five years delivering services");
        template.RootElement.GetProperty("must_have_requirements").GetProperty("details").GetProperty("entries")
            .EnumerateArray().Select(entry => entry.GetProperty("criterion").GetString())
            .Should().Equal("Expert PostgreSQL");
        template.RootElement.GetProperty("desired_criteria")[0].GetProperty("qualification").GetString()
            .Should().Be("Kubernetes certification");
        result.PromptText.Should().NotContain("Original requirement").And.NotContain("Removed responsibility")
            .And.NotContain("Outdated certification").And.NotContain("Unapproved");
        if (useLlm)
        {
            llmContext.Should().Contain("Lead incident response").And.Contain("Expert PostgreSQL")
                .And.NotContain("Original requirement").And.NotContain("Outdated certification");
        }
    }

    [Theory]
    [InlineData(false, false, "default", false)]
    [InlineData(false, true, "default", false)]
    [InlineData(true, false, "default", false)]
    [InlineData(true, true, "default", false)]
    [InlineData(true, false, "system", false)]
    [InlineData(true, true, "system", false)]
    [InlineData(true, false, "job", false)]
    [InlineData(true, true, "job", false)]
    [InlineData(true, false, "default", true)]
    [InlineData(true, true, "default", true)]
    [InlineData(true, false, "system", true)]
    [InlineData(true, true, "system", true)]
    [InlineData(true, false, "job", true)]
    [InlineData(true, true, "job", true)]
    public async Task Handle_AfterSavingReclassifiedItems_MatchesEditJobAndCalculationContract(
        bool useLlm, bool reclassifyAll, string instructionScope, bool categoryMove)
    {
        var job = BuildJobWithApprovedConfig(
            """[{"name":"Technical","weight":1,"description":"Original rubric"}]""",
            """[{"criterion":"SQL"},{"criterion":"Python"}]""", "[]");
        var versions = job.ConfigVersions.ToList();
        _jobRepoMock.Setup(repo => repo.GetByIdAsync(job.Id, It.IsAny<CancellationToken>())).ReturnsAsync(job);
        _jobRepoMock.Setup(repo => repo.GetConfigVersionsAsync(job.Id, It.IsAny<CancellationToken>()))
            .ReturnsAsync(versions);
        _jobRepoMock.Setup(repo => repo.AddConfigVersionAsync(It.IsAny<JobConfigVersion>(), It.IsAny<CancellationToken>()))
            .Callback<JobConfigVersion, CancellationToken>((config, _) => versions.Add(config))
            .Returns(Task.CompletedTask);
        job.ConfigVersions = versions;
        var original = versions.Single();
        var saved = await new UpdateJobConfigCommandHandler(_jobRepoMock.Object).Handle(
            new UpdateJobConfigCommand(
                job.Id,
                $$"""
                {
                  "schemaVersion":"rubric-v2",
                  "categories":[
                    {"id":"technical","name":"Technical","weight":0.7,"description":"SQL and Python are mandatory","order":0},
                    {"id":"desired","name":"Desired Qualifications","weight":0.3,"order":1}
                  ],
                  "items":[
                    {"id":"sql","categoryId":"{{(categoryMove ? "desired" : "technical")}}","text":"SQL","requirementType":"{{(categoryMove ? "must_have" : "desired")}}","order":0,"sourceText":"Mandatory SQL"},
                    {"id":"python","categoryId":"{{(categoryMove && reclassifyAll ? "desired" : "technical")}}","text":"Python","requirementType":"{{(!categoryMove && reclassifyAll ? "desired" : "must_have")}}","order":1,"sourceText":"Mandatory Python"}
                  ]
                }
                """,
                original.MustHavesJson, "[]", 3, "median", 70, 85, 15, "manual",
                null, null, null, original.Id, "approved"), CancellationToken.None);
        // Historical versions must not win even if their version number is higher.
        original.VersionNumber = saved.VersionNumber + 1;
        var visibleConfig = await new GetJobConfigQueryHandler(_jobRepoMock.Object)
            .Handle(new GetJobConfigQuery(job.Id), CancellationToken.None);
        visibleConfig!.Id.Should().Be(saved.Id);

        string? systemInstruction = null;
        string? llmContext = null;
        var llm = new Mock<ILlmProxyService>();
        llm.Setup(service => service.SendPromptAsync(
                It.IsAny<string>(), It.IsAny<string>(), It.IsAny<ScoringProfile>(), It.IsAny<CancellationToken>()))
            .Callback<string, string, ScoringProfile, CancellationToken>((system, context, _, _) =>
            {
                systemInstruction = system;
                llmContext = context;
            })
            .ReturnsAsync("Evaluate the candidate using the supplied rubric.");
        var instructions = new Mock<IPromptGenerationInstructionRepository>();
        if (instructionScope is "system" or "job")
        {
            instructions.Setup(repo => repo.GetActiveAsync(null, It.IsAny<CancellationToken>()))
                .ReturnsAsync(new PromptGenerationInstruction
                {
                    Id = "system-instruction-v2", VersionNumber = 2, Status = "active",
                    InstructionText = "Updated system instruction. Example calculation: SQL and Python are mandatory."
                });
        }
        if (instructionScope == "job")
        {
            instructions.Setup(repo => repo.GetActiveAsync(job.Id, It.IsAny<CancellationToken>()))
                .ReturnsAsync(new PromptGenerationInstruction
                {
                    Id = "job-instruction-v3", JobId = job.Id, VersionNumber = 3, Status = "active",
                    InstructionText = "Custom job instruction. Example calculation: SQL and Python are mandatory."
                });
        }
        var existingPrompt = new ScoringPrompt { PromptText = "Historical scoring instructions", Status = "production-approved" };
        _promptRepoMock.Setup(repo => repo.GetByJobIdAsync(job.Id, It.IsAny<CancellationToken>()))
            .ReturnsAsync([existingPrompt]);
        var handler = new GeneratePromptCommandHandler(
            _promptRepoMock.Object, _jobRepoMock.Object, useLlm ? llm.Object : null, instructions.Object);

        var result = await handler.Handle(new GeneratePromptCommand(job.Id, "author"), CancellationToken.None);

        using var template = JsonDocument.Parse(ExtractTemplateJson(result.PromptText));
        var entries = template.RootElement.GetProperty("must_have_requirements").GetProperty("details").GetProperty("entries");
        entries.EnumerateArray().Select(entry => entry.GetProperty("criterion").GetString())
            .Should().Equal(reclassifyAll ? [] : new[] { "Python" });
        template.RootElement.GetProperty("desired_criteria").EnumerateArray()
            .Select(entry => entry.GetProperty("qualification").GetString())
            .Should().Equal(reclassifyAll ? new[] { "SQL", "Python" } : new[] { "SQL" });
        result.PromptText.Should().Contain("Desired qualifications must never be treated as must-have eligibility gates")
            .And.Contain("Calculation and eligibility rules must use only the current rubric");
        result.PromptText.Should().NotContain("Mandatory SQL").And.NotContain("Mandatory Python")
            .And.NotContain("SQL and Python are mandatory");
        using var metadata = JsonDocument.Parse(result.GenerationMetadataJson!);
        metadata.RootElement.GetProperty("JobConfigVersionId").GetString().Should().Be(visibleConfig.Id);
        existingPrompt.PromptText.Should().Be("Historical scoring instructions");
        existingPrompt.Status.Should().Be("production-approved");
        result.Status.Should().Be("draft");
        if (useLlm)
        {
            systemInstruction.Should().Contain("Calculation and eligibility rules must use only the current rubric");
            switch (instructionScope)
            {
                case "default":
                    systemInstruction.Should().StartWith(GeneratePromptCommandHandler.DefaultGenerationInstruction);
                    result.GenerationInstructionVersionId.Should().BeNull();
                    break;
                case "system":
                    systemInstruction.Should().StartWith("Updated system instruction.");
                    result.GenerationInstructionVersionId.Should().Be("system-instruction-v2");
                    break;
                case "job":
                    systemInstruction.Should().StartWith("Custom job instruction.").And.NotContain("Updated system instruction.");
                    result.GenerationInstructionVersionId.Should().Be("job-instruction-v3");
                    instructions.Verify(repo => repo.GetActiveAsync(null, It.IsAny<CancellationToken>()), Times.Never);
                    break;
            }
            using var context = JsonDocument.Parse(llmContext!);
            context.RootElement.GetProperty("jobConfigVersionId").GetString().Should().Be(visibleConfig.Id);
            context.RootElement.GetProperty("mustHaves").GetArrayLength().Should().Be(reclassifyAll ? 0 : 1);
            context.RootElement.GetProperty("desiredCriteria").GetArrayLength().Should().Be(reclassifyAll ? 2 : 1);
        }
    }

    [Fact]
    public async Task Handle_ExplicitMustHaveCategory_DoesNotPromoteExperienceOrRoleItemsToEligibilityGates()
    {
        var job = BuildJobWithApprovedConfig(
            """
            {
              "schemaVersion":"rubric-v2",
              "categories":[
                {"id":"must","name":"Must-Have Requirements","weight":0.6,"order":0},
                {"id":"desired","name":"Recommended/Desired Qualifications","weight":0.2,"order":1},
                {"id":"experience","name":"Experience Depth & Relevance","weight":0.1,"order":2},
                {"id":"role","name":"Key Performance Areas and Role Context","weight":0.1,"order":3}
              ],
              "items":[
                {"id":"literacy","categoryId":"must","text":"Basic literacy","requirementType":"must_have","order":0},
                {"id":"weather","categoryId":"desired","text":"Outdoor availability","requirementType":"desired","order":0},
                {"id":"experience","categoryId":"experience","text":"Equipment experience","requirementType":"experience","order":0},
                {"id":"emergency","categoryId":"role","text":"Emergency availability","requirementType":"must_have","order":0}
              ]
            }
            """,
            """["Basic literacy","Equipment experience","Emergency availability"]""", "[]");
        _jobRepoMock.Setup(repo => repo.GetByIdAsync(job.Id, It.IsAny<CancellationToken>())).ReturnsAsync(job);
        _promptRepoMock.Setup(repo => repo.GetByJobIdAsync(job.Id, It.IsAny<CancellationToken>())).ReturnsAsync([]);
        var result = await new GeneratePromptCommandHandler(_promptRepoMock.Object, _jobRepoMock.Object)
            .Handle(new GeneratePromptCommand(job.Id, "author"), CancellationToken.None);

        using var template = JsonDocument.Parse(ExtractTemplateJson(result.PromptText));
        template.RootElement.GetProperty("must_have_requirements").GetProperty("details").GetProperty("entries")
            .EnumerateArray().Select(entry => entry.GetProperty("criterion").GetString())
            .Should().Equal("Basic literacy");
        result.PromptText.Should().Contain("There are exactly 1 must-have eligibility gates");
        template.RootElement.GetProperty("category_scores").EnumerateArray()
            .Select(category => category.GetProperty("description").GetString())
            .Should().Contain("Equipment experience").And.Contain("Emergency availability");
    }

    [Fact]
    public async Task Handle_ApprovedItemizedRubricWithItemsRemoved_DoesNotRestoreOldRequirements()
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
            CurrentConfigVersionId = "current-config",
            ConfigVersions = new List<JobConfigVersion>
            {
                new()
                {
                    Id = "current-config",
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
