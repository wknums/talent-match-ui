using FluentAssertions;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using TalentMatch.Application.Applications.Commands;
using TalentMatch.Application.Jobs.Commands;
using TalentMatch.Application.Prompts.Services;
using TalentMatch.Domain.Entities;
using TalentMatch.Domain.Interfaces;
using ApplicationEntity = TalentMatch.Domain.Entities.Application;

namespace TalentMatch.Application.Tests;

public sealed class LegacyScoringImmutabilityTests
{
    [Fact]
    public async Task Reparse_rejects_legacy_result_without_updating_scoring_run()
    {
        var application = new ApplicationEntity { Id = "app-1" };
        var run = new ScoringRun
        {
            Id = "run-1",
            ApplicationId = application.Id,
            PromptVersion = "legacy-prompt",
        };
        var applications = new Mock<IApplicationRepository>();
        applications.Setup(repo => repo.GetByIdAsync(application.Id, It.IsAny<CancellationToken>()))
            .ReturnsAsync(application);
        applications.Setup(repo => repo.GetScoringRunByIdAsync(run.Id, It.IsAny<CancellationToken>()))
            .ReturnsAsync(run);
        var prompts = new Mock<IScoringPromptRepository>();
        prompts.Setup(repo => repo.GetByIdAsync(run.PromptVersion, It.IsAny<CancellationToken>()))
            .ReturnsAsync((ScoringPrompt?)null);
        var handler = new ReparseScoringRunCommandHandler(applications.Object, prompts.Object);

        var action = () => handler.Handle(
            new ReparseScoringRunCommand(application.Id, run.Id, """{"overall_score":90}"""),
            CancellationToken.None);

        await action.Should().ThrowAsync<InvalidOperationException>()
            .WithMessage("*legacy prompt*view-only*");
        applications.Verify(
            repo => repo.UpdateScoringRunAsync(It.IsAny<ScoringRun>(), It.IsAny<CancellationToken>()),
            Times.Never);
    }

    [Theory]
    [InlineData("""{"overall_score":99,"category_scores":[{"name":"Experience","score":80}],"must_have_requirements":{"passed":true,"details":{"entries":[{"criterion":"Basic literacy","passed":true}]}}}""")]
    [InlineData("""{"overall_score":99,"category_scores":[{"name":"Experience","score":80},{"name":"Industry Experience","score":40}],"must_have_requirements":{"passed":true,"details":{"entries":[{"criterion":"Basic literacy","passed":true},{"criterion":"Old requirement","passed":true}]}}}""")]
    public async Task Reparse_rejects_responses_that_do_not_match_the_bound_rubric(string rawJson)
    {
        var fixture = CreateBoundReparseFixture();
        var originalGate = fixture.Run.MustHaveEvaluationJson;
        var originalCategories = fixture.Run.CategoryScoresJson;

        var action = () => fixture.Handler.Handle(
            new ReparseScoringRunCommand("app-1", fixture.Run.Id, rawJson), CancellationToken.None);

        await action.Should().ThrowAsync<InvalidDataException>();
        fixture.Run.TotalScore.Should().Be(70);
        fixture.Run.MustHaveEvaluationJson.Should().Be(originalGate);
        fixture.Run.CategoryScoresJson.Should().Be(originalCategories);
        fixture.Applications.Verify(
            repo => repo.UpdateScoringRunAsync(It.IsAny<ScoringRun>(), It.IsAny<CancellationToken>()),
            Times.Never);
    }

    [Fact]
    public async Task Reparse_valid_response_recalculates_using_bound_weights()
    {
        var fixture = CreateBoundReparseFixture();
        const string response = """
            {"overall_score":99,"category_scores":[
              {"name":"experience","score":80},{"name":"Industry Experience","score":40}],
             "must_have_requirements":{"passed":true,"details":{"entries":[
              {"criterion":"Basic literacy","passed":true,"evidence":"Literacy evidence"}]}}}
            """;

        var result = await fixture.Handler.Handle(
            new ReparseScoringRunCommand("app-1", fixture.Run.Id, response), CancellationToken.None);

        result.ScoringRun.TotalScore.Should().Be(70);
        result.ScoringRun.CategoryScoresJson.Should().Contain("Experience");
        fixture.Applications.Verify(
            repo => repo.UpdateScoringRunAsync(fixture.Run, It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task Reparse_gate_only_fallback_preserves_the_existing_categories_and_total()
    {
        var fixture = CreateBoundReparseFixture();
        var originalCategories = fixture.Run.CategoryScoresJson;

        var result = await fixture.Handler.Handle(
            new ReparseScoringRunCommand("app-1", fixture.Run.Id), CancellationToken.None);

        result.Source.Should().Be("stored_must_have_json");
        result.ScoringRun.TotalScore.Should().Be(70);
        result.ScoringRun.CategoryScoresJson.Should().Be(originalCategories);
        fixture.Applications.Verify(
            repo => repo.UpdateScoringRunAsync(fixture.Run, It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task Reaggregate_rejects_legacy_results_before_updating_application()
    {
        var application = new ApplicationEntity
        {
            Id = "app-1",
            Status = "Completed",
            FinalScore = 82,
        };
        var run = new ScoringRun
        {
            ApplicationId = application.Id,
            PromptVersion = "legacy-prompt",
            TotalScore = 82,
        };
        var job = new Job { Id = "job-1", Applications = [application] };
        var jobs = new Mock<IJobRepository>();
        jobs.Setup(repo => repo.GetByIdAsync(job.Id, It.IsAny<CancellationToken>()))
            .ReturnsAsync(job);
        var applications = new Mock<IApplicationRepository>();
        applications.Setup(repo => repo.GetScoringRunsAsync(application.Id, It.IsAny<CancellationToken>()))
            .ReturnsAsync([run]);
        var prompts = new Mock<IScoringPromptRepository>();
        prompts.Setup(repo => repo.GetByIdAsync(run.PromptVersion, It.IsAny<CancellationToken>()))
            .ReturnsAsync((ScoringPrompt?)null);
        var handler = new ReAggregateJobCommandHandler(
            jobs.Object,
            applications.Object,
            prompts.Object,
            NullLogger<ReAggregateJobCommandHandler>.Instance);

        var action = () => handler.Handle(new ReAggregateJobCommand(job.Id), CancellationToken.None);

        await action.Should().ThrowAsync<InvalidOperationException>()
            .WithMessage("*legacy prompt*legacy results are view-only*");
        applications.Verify(
            repo => repo.UpdateAsync(It.IsAny<ApplicationEntity>(), It.IsAny<CancellationToken>()),
            Times.Never);
        applications.Verify(
            repo => repo.SetAggregatedResultAsync(It.IsAny<AggregatedResult>(), It.IsAny<CancellationToken>()),
            Times.Never);
    }

    private static (ReparseScoringRunCommandHandler Handler, Mock<IApplicationRepository> Applications, ScoringRun Run)
        CreateBoundReparseFixture()
    {
        var application = new ApplicationEntity { Id = "app-1", JobId = "job-1" };
        var run = new ScoringRun
        {
            Id = "run-1",
            ApplicationId = application.Id,
            PromptVersion = "prompt-1",
            TotalScore = 70,
            CategoryScoresJson = """{"Experience":80,"Industry Experience":40}""",
            MustHaveEvaluationJson = """
                {"passed":true,"details":{"entries":[
                  {"criterion":"Basic literacy","passed":true,"evidence":"Literacy evidence"}]}}
                """,
        };
        var config = new JobConfigVersion
        {
            Id = "config-1",
            JobId = application.JobId,
            VersionNumber = 1,
            RubricApprovalStatus = "approved",
            RubricJson = """[{"name":"Experience","weight":0.75},{"name":"Industry Experience","weight":0.25}]""",
            MustHavesJson = """["Basic literacy"]""",
            DesiredCriteriaJson = "[]",
        };
        var binding = new ScoringPromptRubricBinding(
            config.Id, config.VersionNumber, config.RubricJson, config.MustHavesJson, config.DesiredCriteriaJson);
        var prompt = new ScoringPrompt
        {
            Id = run.PromptVersion,
            JobId = config.JobId,
            VersionNumber = 1,
            GenerationMetadataJson = ScoringPromptRubricBinding.BindMetadata(null, config),
            PromptText = ScoringPromptRubricBinding.AppendOutputContract("score", binding),
        };
        var applications = new Mock<IApplicationRepository>();
        applications.Setup(repo => repo.GetByIdAsync(application.Id, It.IsAny<CancellationToken>()))
            .ReturnsAsync(application);
        applications.Setup(repo => repo.GetScoringRunByIdAsync(run.Id, It.IsAny<CancellationToken>()))
            .ReturnsAsync(run);
        var prompts = new Mock<IScoringPromptRepository>();
        prompts.Setup(repo => repo.GetByIdAsync(prompt.Id, It.IsAny<CancellationToken>()))
            .ReturnsAsync(prompt);

        return (new ReparseScoringRunCommandHandler(applications.Object, prompts.Object), applications, run);
    }
}
