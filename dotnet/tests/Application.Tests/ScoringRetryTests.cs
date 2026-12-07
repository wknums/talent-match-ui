using System.Text.Json;
using FluentAssertions;
using Moq;
using TalentMatch.Application.Common.Interfaces;
using TalentMatch.Application.Common.Services;
using TalentMatch.Application.Scoring.Commands;
using TalentMatch.Application.Prompts.Commands;
using TalentMatch.Application.Prompts.Services;
using TalentMatch.Domain.Entities;
using TalentMatch.Domain.Interfaces;

namespace TalentMatch.Application.Tests;

public class ScoringRetryTests
{
    private const string ExtraGateResponse = """
        {"overall_score":82,"category_scores":[{"name":"Skills","weight":1,"score":82}],
         "must_have_requirements":{"passed":false,"details":{"entries":[
          {"criterion":"Basic literacy","passed":true,"evidence":"Literacy evidence"},
          {"criterion":"Equipment experience","passed":false,"evidence":"Not established"},
          {"criterion":"Emergency availability","passed":true,"evidence":"Availability evidence"}
        ]}}}
        """;
    private const string CorrectGateResponse = """
        {"overall_score":82,"category_scores":[{"name":"Skills","weight":1,"score":82}],
         "must_have_requirements":{"passed":true,"details":{"entries":[
          {"criterion":"Basic literacy","passed":true,"evidence":"Literacy evidence"}
        ]}}}
        """;

    [Theory]
    [InlineData("default")]
    [InlineData("system")]
    [InlineData("job")]
    public async Task Handle_ExtraEligibilityChecks_RetriesAgainstSelectedPromptContractBeforeSaving(string instructionScope)
    {
        var prompt = await GenerateContractPromptAsync(instructionScope);
        var fixture = CreateFixture(prompt);
        var calls = new List<string>();
        fixture.Llm.Setup(service => service.ScoreWithDocumentAsync(
                It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(),
                It.IsAny<string>(), 1, It.IsAny<CancellationToken>()))
            .Callback<string, byte[], string, string, int, CancellationToken>((text, _, _, _, _, _) => calls.Add(text))
            .ReturnsAsync(() => new[] { calls.Count == 1 ? ExtraGateResponse : CorrectGateResponse });

        var result = await fixture.Handler.Handle(CreateCommand() with
        {
            JobDescriptionText = "Original specification required literacy, equipment experience and emergency availability."
        }, CancellationToken.None);

        calls.Should().HaveCount(2);
        using var gate = JsonDocument.Parse(result.Runs.Single().MustHaveEvaluationJson);
        gate.RootElement.GetProperty("passed").GetBoolean().Should().BeTrue();
        gate.RootElement.GetProperty("details").GetProperty("entries").EnumerateArray()
            .Select(entry => entry.GetProperty("criterion").GetString()).Should().Equal("Basic literacy");
        var executionContract = calls[0][calls[0].LastIndexOf("## Execution Eligibility Contract", StringComparison.Ordinal)..];
        executionContract.Should().Contain("Basic literacy").And.NotContain("Equipment experience")
            .And.NotContain("Emergency availability");
        fixture.Applications.Verify(repo => repo.AddScoringRunAsync(
            It.IsAny<ScoringRun>(), It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task Handle_PersistentlyWrongEligibilityChecks_FailsWithoutSavingMisleadingResults()
    {
        var fixture = CreateFixture(await GenerateContractPromptAsync("default"));
        fixture.Llm.Setup(service => service.ScoreWithDocumentAsync(
                It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(),
                It.IsAny<string>(), 1, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new[] { ExtraGateResponse });

        var act = () => fixture.Handler.Handle(CreateCommand(), CancellationToken.None);

        var failure = await act.Should().ThrowAsync<ScoringRetriesExhaustedException>();
        failure.Which.InnerException.Should().BeOfType<InvalidDataException>();
        fixture.Applications.Verify(repo => repo.AddScoringRunAsync(
            It.IsAny<ScoringRun>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task Handle_EligibilityUsesFrozenPrompt_NotLaterJobRubric()
    {
        var prompt = await GenerateContractPromptAsync("default");
        var fixture = CreateFixture(prompt);
        fixture.Llm.Setup(service => service.ScoreWithDocumentAsync(
                It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(),
                It.IsAny<string>(), 1, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new[] { CorrectGateResponse });

        var result = await fixture.Handler.Handle(CreateCommand() with
        {
            RubricJson = """
                {"schemaVersion":"rubric-v2","categories":[{"id":"skills","name":"Skills","weight":1}],
                 "items":[{"id":"new","categoryId":"skills","text":"New requirement added later","requirementType":"must_have"}]}
                """
        }, CancellationToken.None);

        using var gate = JsonDocument.Parse(result.Runs.Single().MustHaveEvaluationJson);
        gate.RootElement.GetProperty("details").GetProperty("entries").EnumerateArray()
            .Select(entry => entry.GetProperty("criterion").GetString()).Should().Equal("Basic literacy");
        result.Runs.Single().PromptVersion.Should().Be(prompt.Id);
    }

    [Fact]
    public async Task Handle_RecalculatesTotalUsingWeightsBoundToSelectedPrompt()
    {
        var config = new JobConfigVersion
        {
            Id = "rubric-v1",
            JobId = "job-1",
            VersionNumber = 1,
            RubricApprovalStatus = "approved",
            RubricJson = """
                [{"name":"Technical","weight":0.75},{"name":"Communication","weight":0.25}]
                """,
            MustHavesJson = "[]",
            DesiredCriteriaJson = "[]",
        };
        var binding = new ScoringPromptRubricBinding(
            config.Id, config.VersionNumber, config.RubricJson, config.MustHavesJson, config.DesiredCriteriaJson);
        var prompt = new ScoringPrompt
        {
            Id = "prompt-1",
            JobId = "job-1",
            VersionNumber = 1,
            GenerationMetadataJson = ScoringPromptRubricBinding.BindMetadata(null, config),
            PromptText = ScoringPromptRubricBinding.AppendOutputContract("score", binding),
        };
        var fixture = CreateFixture(prompt);
        fixture.Llm.Setup(service => service.ScoreWithDocumentAsync(
                It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(),
                It.IsAny<string>(), 1, It.IsAny<CancellationToken>()))
            .ReturnsAsync(["""
                {"overall_score":99,"category_scores":[
                  {"name":"Technical","weight":0.01,"score":80},
                  {"name":"Communication","weight":0.99,"score":40}
                ],"must_have_requirements":{"passed":true,"details":{"entries":[]}}}
                """]);

        var result = await fixture.Handler.Handle(CreateCommand() with
        {
            RubricJson = """[{"name":"Technical","weight":0.1},{"name":"Communication","weight":0.9}]"""
        }, CancellationToken.None);

        result.Runs.Should().ContainSingle();
        result.Runs[0].TotalScore.Should().Be(70);
        result.ScoringConfigVersionId.Should().Be("rubric-v1");
    }

    [Theory]
    [InlineData("""[{"name":"Experience","score":80}]""")]
    [InlineData("""[{"name":"Experience","score":80},{"name":"Industry Experience","score":40},{"name":"Other","score":90}]""")]
    [InlineData("""[{"name":"Experience","score":80},{"name":"Industry","score":40}]""")]
    [InlineData("""[{"name":"Experience","score":80},{"name":"Experience","score":40},{"name":"Industry Experience","score":40}]""")]
    [InlineData("""[{"name":"Experience","score":80},{"name":"experience","score":40},{"name":"Industry Experience","score":40}]""")]
    public async Task Handle_InvalidCategories_RetriesBeforeSaving(string categories)
    {
        var config = new JobConfigVersion
        {
            Id = "config-1",
            JobId = "job-1",
            VersionNumber = 1,
            RubricApprovalStatus = "approved",
            RubricJson = """[{"name":"Experience","weight":0.75},{"name":"Industry Experience","weight":0.25}]""",
            MustHavesJson = "[]",
            DesiredCriteriaJson = "[]",
        };
        var binding = new ScoringPromptRubricBinding(
            config.Id, config.VersionNumber, config.RubricJson, config.MustHavesJson, config.DesiredCriteriaJson);
        var prompt = new ScoringPrompt
        {
            Id = "prompt-1",
            JobId = config.JobId,
            GenerationMetadataJson = ScoringPromptRubricBinding.BindMetadata(null, config),
            PromptText = ScoringPromptRubricBinding.AppendOutputContract("score", binding),
        };
        var fixture = CreateFixture(prompt);
        var invalidResponse = """{"overall_score":99,"category_scores":""" + categories
            + ""","must_have_requirements":{"passed":true,"details":{"entries":[]}}}""";
        const string validResponse = """
            {"overall_score":99,"category_scores":[
              {"name":"Experience","score":80},{"name":"Industry Experience","score":40}],
             "must_have_requirements":{"passed":true,"details":{"entries":[]}}}
            """;
        fixture.Llm.SetupSequence(service => service.ScoreWithDocumentAsync(
                It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(),
                It.IsAny<string>(), 1, It.IsAny<CancellationToken>()))
            .ReturnsAsync([invalidResponse])
            .ReturnsAsync([validResponse]);

        var result = await fixture.Handler.Handle(CreateCommand(), CancellationToken.None);

        result.Runs.Should().ContainSingle().Which.TotalScore.Should().Be(70);
        fixture.Llm.Verify(service => service.ScoreWithDocumentAsync(
            It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(),
            It.IsAny<string>(), 1, It.IsAny<CancellationToken>()), Times.Exactly(2));
        fixture.Applications.Verify(repo => repo.AddScoringRunAsync(
            It.IsAny<ScoringRun>(), It.IsAny<CancellationToken>()), Times.Once);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Handle_EmptyMustHaveContract_RequiresEmptyPassingGate(bool gatePassed)
    {
        var fixture = CreateFixture(await GenerateContractPromptAsync("default", noMustHaves: true));
        fixture.Llm.Setup(service => service.ScoreWithDocumentAsync(
                It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(),
                It.IsAny<string>(), 1, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new[] { JsonSerializer.Serialize(new
            {
                overall_score = 82,
                category_scores = new[] { new { name = "Skills", weight = 1, score = 82 } },
                must_have_requirements = new { passed = gatePassed, details = new { entries = Array.Empty<object>() } }
            }) });

        if (gatePassed)
        {
            var result = await fixture.Handler.Handle(CreateCommand(), CancellationToken.None);
            using var gate = JsonDocument.Parse(result.Runs.Single().MustHaveEvaluationJson);
            gate.RootElement.GetProperty("passed").GetBoolean().Should().BeTrue();
        }
        else
        {
            var act = () => fixture.Handler.Handle(CreateCommand(), CancellationToken.None);
            await act.Should().ThrowAsync<ScoringRetriesExhaustedException>();
            fixture.Applications.Verify(repo => repo.AddScoringRunAsync(
                It.IsAny<ScoringRun>(), It.IsAny<CancellationToken>()), Times.Never);
        }
    }

    [Fact]
    public async Task Handle_MissingEligibilityEntries_DoesNotAcceptRecommendationOnlyFallback()
    {
        var fixture = CreateFixture(await GenerateContractPromptAsync("default"));
        fixture.Llm.Setup(service => service.ScoreWithDocumentAsync(
                It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(),
                It.IsAny<string>(), 1, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new[] { """{"overall_score":82,"category_scores":[{"name":"Skills","weight":1,"score":82}],"recommendation":"Eligible"}""" });

        var act = () => fixture.Handler.Handle(CreateCommand(), CancellationToken.None);

        await act.Should().ThrowAsync<ScoringRetriesExhaustedException>();
        fixture.Applications.Verify(repo => repo.AddScoringRunAsync(
            It.IsAny<ScoringRun>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task Handle_CanReturnParsedRunsWithoutPersistingBeforeOwnershipIsChecked()
    {
        var fixture = CreateFixture();
        fixture.Llm.Setup(x => x.ScoreWithDocumentAsync(
                It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(),
                It.IsAny<string>(), 1, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new[] { """{"overallScore":82,"categoryScores":[{"name":"Skills","weight":1,"score":82}],"mustHaveRequirements":{"passed":true,"details":{"entries":[{"criterion":"Basic literacy","passed":true,"evidence":"Literacy evidence"}]}}}""" });

        var result = await fixture.Handler.Handle(CreateCommand() with { PersistResults = false }, CancellationToken.None);

        result.Runs.Should().ContainSingle();
        result.Runs[0].TotalScore.Should().Be(82);
        fixture.Applications.Verify(repo => repo.AddScoringRunAsync(
            It.IsAny<ScoringRun>(), It.IsAny<CancellationToken>()), Times.Never);
        fixture.Applications.Verify(repo => repo.UpdateAsync(
            It.IsAny<Domain.Entities.Application>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Theory]
    [InlineData(1, true)]
    [InlineData(2, true)]
    [InlineData(3, true)]
    [InlineData(4, false)]
    public void CanRetry_QueuesOnlyAfterThreeAutomaticRetries(int failureCount, bool expected)
    {
        ScoringRetryPolicy.CanRetry(failureCount).Should().Be(expected);
    }

    [Fact]
    public async Task Handle_RetriesMalformedJsonBeforePersistingRun()
    {
        var fixture = CreateFixture();
        fixture.Llm.SetupSequence(x => x.ScoreWithDocumentAsync(
                It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(),
                It.IsAny<string>(), 1, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new[] { "not-json" })
            .ReturnsAsync(new[] { """{"overallScore":82,"categoryScores":[{"name":"Skills","weight":1,"score":82}],"mustHaveRequirements":{"passed":true,"details":{"entries":[{"criterion":"Basic literacy","passed":true,"evidence":"Literacy evidence"}]}}}""" });

        var result = await fixture.Handler.Handle(CreateCommand(), CancellationToken.None);

        result.Runs.Should().ContainSingle();
        result.Runs[0].TotalScore.Should().Be(82);
        fixture.Applications.Verify(
            x => x.AddScoringRunAsync(It.IsAny<ScoringRun>(), It.IsAny<CancellationToken>()),
            Times.Once);
        fixture.Llm.Verify(
            x => x.ScoreWithDocumentAsync(
                It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(),
                It.IsAny<string>(), 1, It.IsAny<CancellationToken>()),
            Times.Exactly(2));
    }

    [Fact]
    public async Task Handle_RetriesTimeoutBeforePersistingRun()
    {
        var fixture = CreateFixture();
        fixture.Llm.SetupSequence(x => x.ScoreWithDocumentAsync(
                It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(),
                It.IsAny<string>(), 1, It.IsAny<CancellationToken>()))
            .ThrowsAsync(new TaskCanceledException("scoring timed out"))
            .ReturnsAsync(new[] { """{"overallScore":74,"categoryScores":[{"name":"Skills","weight":1,"score":74}],"mustHaveRequirements":{"passed":true,"details":{"entries":[{"criterion":"Basic literacy","passed":true,"evidence":"Literacy evidence"}]}}}""" });

        var result = await fixture.Handler.Handle(CreateCommand(), CancellationToken.None);

        result.Runs.Should().ContainSingle();
        result.Runs[0].TotalScore.Should().Be(74);
        fixture.Llm.Verify(
            x => x.ScoreWithDocumentAsync(
                It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(),
                It.IsAny<string>(), 1, It.IsAny<CancellationToken>()),
            Times.Exactly(2));
    }

    [Fact]
    public async Task Handle_ThrowsMalformedJsonAfterFourthPersistentFailure()
    {
        var fixture = CreateFixture();
        fixture.Llm.Setup(x => x.ScoreWithDocumentAsync(
                It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(),
                It.IsAny<string>(), 1, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new[] { "still-not-json" });

        var act = () => fixture.Handler.Handle(CreateCommand(), CancellationToken.None);

        var exception = await act.Should().ThrowAsync<ScoringRetriesExhaustedException>();
        exception.Which.FailureCount.Should().Be(4);
        fixture.Llm.Verify(
            x => x.ScoreWithDocumentAsync(
                It.IsAny<string>(), It.IsAny<byte[]>(), It.IsAny<string>(),
                It.IsAny<string>(), 1, It.IsAny<CancellationToken>()),
            Times.Exactly(4));
        fixture.Applications.Verify(
            x => x.AddScoringRunAsync(It.IsAny<ScoringRun>(), It.IsAny<CancellationToken>()),
            Times.Never);
    }

    [Fact]
    public async Task Handle_ResolvesBoundPromptPlaceholderToTheLiveDefaultProfile()
    {
        var catalog = new Mock<IReasoningModelCatalog>();
        catalog.Setup(item => item.ResolveForExecutionAsync(
                "passthrough-llm",
                "medium",
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(new ScoringProfile("gpt-5.6-luna", "high"));
        var boundPrompt = CreateBoundPrompt();
        boundPrompt.ModelId = "passthrough-llm";
        boundPrompt.ReasoningLevel = "medium";
        var fixture = CreateFixture(boundPrompt, catalog.Object);
        fixture.Llm.Setup(item => item.ScoreWithDocumentAsync(
                It.IsAny<string>(),
                It.IsAny<byte[]>(),
                It.IsAny<string>(),
                It.IsAny<string>(),
                new ScoringProfile("gpt-5.6-luna", "high"),
                1,
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(["""{"overallScore":82,"categoryScores":[{"name":"Skills","weight":1,"score":82}],"mustHaveRequirements":{"passed":true,"details":{"entries":[{"criterion":"Basic literacy","passed":true,"evidence":"Literacy evidence"}]}}}"""]);

        var result = await fixture.Handler.Handle(
            CreateCommand() with { PersistResults = false },
            CancellationToken.None);

        result.Runs.Should().ContainSingle();
        result.Runs[0].AiModelId.Should().Be("gpt-5.6-luna");
        result.Runs[0].ReasoningLevel.Should().Be("high");
        catalog.Verify(item => item.ResolveForExecutionAsync(
            "passthrough-llm",
            "medium",
            It.IsAny<CancellationToken>()), Times.Once);
    }

    private static async Task<ScoringPrompt> GenerateContractPromptAsync(string instructionScope, bool noMustHaves = false)
    {
        var jobs = new Mock<IJobRepository>();
        jobs.Setup(repo => repo.GetByIdAsync("job-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new Job
            {
                Id = "job-1", CurrentConfigVersionId = "config-edited",
                ConfigVersions =
                [
                    new JobConfigVersion
                    {
                        Id = "config-original", JobId = "job-1", VersionNumber = 1, RubricApprovalStatus = "approved",
                        RubricJson = """[{"name":"Skills","weight":1}]""",
                        MustHavesJson = """["Basic literacy","Equipment experience","Emergency availability"]"""
                    },
                    new JobConfigVersion
                    {
                        Id = "config-edited", JobId = "job-1", VersionNumber = 2, RubricApprovalStatus = "approved",
                        RubricJson = """[{"name":"Skills","weight":1}]""",
                        MustHavesJson = noMustHaves ? "[]" : """["Basic literacy"]"""
                    }
                ]
            });
        var instructions = new Mock<IPromptGenerationInstructionRepository>();
        if (instructionScope is "system" or "job")
            instructions.Setup(repo => repo.GetActiveAsync(null, It.IsAny<CancellationToken>()))
                .ReturnsAsync(new PromptGenerationInstruction { InstructionText = "Updated system scoring-generation instruction." });
        if (instructionScope == "job")
            instructions.Setup(repo => repo.GetActiveAsync("job-1", It.IsAny<CancellationToken>()))
                .ReturnsAsync(new PromptGenerationInstruction { JobId = "job-1", InstructionText = "Custom job scoring-generation instruction." });
        var generation = new Mock<ILlmProxyService>();
        generation.Setup(service => service.SendPromptAsync(
                It.IsAny<string>(), It.IsAny<string>(), It.IsAny<ScoringProfile>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync("Evaluate this original specification: {{JOB_SPEC_TEXT}}");
        var prompts = new Mock<IScoringPromptRepository>();
        prompts.Setup(repo => repo.GetByJobIdAsync("job-1", It.IsAny<CancellationToken>())).ReturnsAsync([]);
        var prompt = await new GeneratePromptCommandHandler(prompts.Object, jobs.Object, generation.Object, instructions.Object)
            .Handle(new GeneratePromptCommand("job-1", "author"), CancellationToken.None);
        prompt.Id = "prompt-1";
        prompt.Status = "active";
        return prompt;
    }

    private static ScoreApplicationCommand CreateCommand()
        => new("app-1", "job-1", 1, "prompt-1", "Job description");

    private static RetryFixture CreateFixture(
        ScoringPrompt? scoringPrompt = null,
        IReasoningModelCatalog? reasoningModels = null)
    {
        var llm = new Mock<ILlmProxyService>();
        var applications = new Mock<IApplicationRepository>();
        var prompts = new Mock<IScoringPromptRepository>();
        var blobs = new Mock<IBlobStore>();

        prompts.Setup(x => x.GetByIdAsync("prompt-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(scoringPrompt ?? CreateBoundPrompt());
        applications.Setup(x => x.GetDocumentsAsync("app-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new[]
            {
                new ApplicationDocument
                {
                    Id = "doc-1",
                    ApplicationId = "app-1",
                    FileName = "candidate.pdf",
                    FileType = "application/pdf",
                    ContentBase64 = Convert.ToBase64String("cv"u8.ToArray()),
                },
            });
        applications.Setup(x => x.GetByIdAsync("app-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new TalentMatch.Domain.Entities.Application
            {
                Id = "app-1",
                JobId = "job-1",
                CandidateName = "Candidate",
            });

        var handler = new ScoreApplicationCommandHandler(
            llm.Object,
            applications.Object,
            prompts.Object,
            blobs.Object,
            (_, _) => Task.CompletedTask,
            reasoningModels: reasoningModels);

        return new RetryFixture(handler, llm, applications);
    }

    private static ScoringPrompt CreateBoundPrompt()
    {
        var config = new JobConfigVersion
        {
            Id = "config-1",
            JobId = "job-1",
            VersionNumber = 1,
            RubricApprovalStatus = "approved",
            RubricJson = """[{"name":"Skills","weight":1}]""",
            MustHavesJson = """["Basic literacy"]""",
            DesiredCriteriaJson = "[]",
        };
        var binding = new ScoringPromptRubricBinding(
            config.Id, config.VersionNumber, config.RubricJson, config.MustHavesJson, config.DesiredCriteriaJson);
        return new ScoringPrompt
        {
            Id = "prompt-1",
            JobId = "job-1",
            PromptText = ScoringPromptRubricBinding.AppendOutputContract("Score {{JOB_SPEC_TEXT}}", binding),
            GenerationMetadataJson = ScoringPromptRubricBinding.BindMetadata(null, config),
            ModelId = "o3",
            ReasoningLevel = "high",
        };
    }

    private sealed record RetryFixture(
        ScoreApplicationCommandHandler Handler,
        Mock<ILlmProxyService> Llm,
        Mock<IApplicationRepository> Applications);
}
