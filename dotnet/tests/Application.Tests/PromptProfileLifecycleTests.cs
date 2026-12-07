using FluentAssertions;
using Moq;
using TalentMatch.Application.Common.Interfaces;
using TalentMatch.Application.Prompts.Commands;
using TalentMatch.Application.Prompts.Services;
using TalentMatch.Domain.Entities;
using TalentMatch.Domain.Interfaces;

namespace TalentMatch.Application.Tests;

public sealed class PromptProfileLifecycleTests
{
    private static readonly ScoringProfile CurrentProfile = new("model-current", "high");

    [Fact]
    public async Task Comment_update_preserves_existing_rating()
    {
        var prompt = BoundPrompt("prompt-1");
        prompt.Rating = 4;
        prompt.Comments = "Old comment";
        var repository = new Mock<IScoringPromptRepository>();
        repository.Setup(item => item.GetByIdAsync("prompt-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(prompt);
        repository.Setup(item => item.UpdateAsync(prompt, It.IsAny<CancellationToken>()))
            .Returns(Task.CompletedTask);

        var result = await new RatePromptCommandHandler(repository.Object)
            .Handle(new RatePromptCommand("prompt-1", null, "Updated comment"), CancellationToken.None);

        result.Rating.Should().Be(4);
        result.Comments.Should().Be("Updated comment");
    }

    [Fact]
    public async Task Create_test_run_rejects_inactive_prompt()
    {
        var prompts = new Mock<IScoringPromptRepository>();
        prompts.Setup(item => item.GetByIdAsync("prompt-3", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new ScoringPrompt
            {
                Id = "prompt-3",
                JobId = "job-1",
                VersionNumber = 3,
                Status = "inactive",
                ModelId = "o3",
                ReasoningLevel = "high",
            });
        var handler = new CreatePromptTestRunCommandHandler(
            null!,
            prompts.Object,
            null!,
            null!,
            null!,
            null!,
            null!);

        var action = () => handler.Handle(
            new CreatePromptTestRunCommand("job-1", "prompt-3", []),
            CancellationToken.None);

        await action.Should().ThrowAsync<InvalidOperationException>()
            .WithMessage("Prompt v3 is inactive. Activate or approve it before creating a test run.");
    }

    [Fact]
    public async Task Create_test_run_rejects_legacy_prompt_before_scoring()
    {
        var prompt = new ScoringPrompt
        {
            Id = "legacy-prompt",
            JobId = "job-1",
            VersionNumber = 3,
            Status = "active",
        };
        var prompts = new Mock<IScoringPromptRepository>();
        prompts.Setup(item => item.GetByIdAsync(prompt.Id, It.IsAny<CancellationToken>()))
            .ReturnsAsync(prompt);
        var handler = new CreatePromptTestRunCommandHandler(
            null!,
            prompts.Object,
            null!,
            Mock.Of<IJobRepository>(),
            null!,
            null!,
            null!);

        var action = () => handler.Handle(
            new CreatePromptTestRunCommand("job-1", prompt.Id, []),
            CancellationToken.None);

        await action.Should().ThrowAsync<InvalidOperationException>()
            .WithMessage("*legacy prompt without a verified rubric binding*");
        prompts.Verify(item => item.UpdateAsync(It.IsAny<ScoringPrompt>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task Activate_rejects_legacy_prompt_without_changing_prompt_status()
    {
        var prompt = new ScoringPrompt
        {
            Id = "legacy-prompt",
            JobId = "job-1",
            VersionNumber = 3,
            Status = "inactive",
        };
        var prompts = new Mock<IScoringPromptRepository>();
        prompts.Setup(item => item.GetByIdAsync(prompt.Id, It.IsAny<CancellationToken>()))
            .ReturnsAsync(prompt);
        var handler = new ActivatePromptCommandHandler(
            prompts.Object,
            Mock.Of<IProcessingEventRepository>(),
            Mock.Of<IJobRepository>());

        var action = () => handler.Handle(
            new ActivatePromptCommand(prompt.Id, "reviewer"),
            CancellationToken.None);

        await action.Should().ThrowAsync<InvalidOperationException>()
            .WithMessage("*legacy prompt without a verified rubric binding*");
        prompt.Status.Should().Be("inactive");
        prompts.Verify(item => item.UpdateAsync(It.IsAny<ScoringPrompt>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task Production_approval_rejects_legacy_prompt_before_approving()
    {
        var prompt = new ScoringPrompt
        {
            Id = "legacy-prompt",
            JobId = "job-1",
            VersionNumber = 3,
            Status = "active",
            ModelId = CurrentProfile.ModelId,
            ReasoningLevel = CurrentProfile.ReasoningLevel,
        };
        var prompts = new Mock<IScoringPromptRepository>();
        prompts.Setup(item => item.GetByIdAsync(prompt.Id, It.IsAny<CancellationToken>()))
            .ReturnsAsync(prompt);
        var handler = new ApprovePromptForProductionCommandHandler(
            prompts.Object,
            Mock.Of<IPromptTestRunRepository>(),
            Mock.Of<IProcessingEventRepository>(),
            Mock.Of<IJobRepository>(),
            ProfileProvider(CurrentProfile).Object);

        var action = () => handler.Handle(
            new ApprovePromptForProductionCommand(prompt.Id, "reviewer"),
            CancellationToken.None);

        await action.Should().ThrowAsync<InvalidOperationException>()
            .WithMessage("*legacy prompt without a verified rubric binding*");
        prompt.Status.Should().Be("active");
        prompts.Verify(item => item.UpdateAsync(It.IsAny<ScoringPrompt>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task Edit_creates_new_version_without_mutating_source()
    {
        var source = new ScoringPrompt
        {
            Id = "prompt-1",
            JobId = "job-1",
            VersionNumber = 2,
            PromptText = "original",
            Status = "production-approved",
            Source = "generated",
            ModelId = "old-model",
            ReasoningLevel = "low",
        };
        var repository = new Mock<IScoringPromptRepository>();
        repository.Setup(item => item.GetByIdAsync("prompt-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(source);
        repository.Setup(item => item.GetByJobIdAsync("job-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync([source]);
        ScoringPrompt? added = null;
        repository.Setup(item => item.AddAsync(It.IsAny<ScoringPrompt>(), It.IsAny<CancellationToken>()))
            .Callback<ScoringPrompt, CancellationToken>((prompt, _) => added = prompt)
            .Returns(Task.CompletedTask);
        var profiles = ProfileProvider(CurrentProfile);
        var jobs = new Mock<IJobRepository>();
        jobs.Setup(item => item.GetByIdAsync("job-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(JobWithApprovedRubric());

        var result = await new EditPromptCommandHandler(repository.Object, jobs.Object, profiles.Object)
            .Handle(new EditPromptCommand("prompt-1", "edited", "reviewer"), CancellationToken.None);

        source.PromptText.Should().Be("original");
        source.Status.Should().Be("production-approved");
        result.Should().BeSameAs(added);
        result.VersionNumber.Should().Be(3);
        result.Status.Should().Be("draft");
        result.PromptText.Should().StartWith("edited");
        result.GenerationMetadataJson.Should().Contain("\"rubricBinding\"");
        result.ModelId.Should().Be(CurrentProfile.ModelId);
        result.ReasoningLevel.Should().Be(CurrentProfile.ReasoningLevel);
        repository.Verify(item => item.UpdateAsync(
            It.IsAny<ScoringPrompt>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task Generate_prefers_job_instruction_and_snapshots_provenance_and_profile()
    {
        var prompts = new Mock<IScoringPromptRepository>();
        prompts.Setup(item => item.GetByJobIdAsync("job-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync([]);
        ScoringPrompt? added = null;
        prompts.Setup(item => item.AddAsync(It.IsAny<ScoringPrompt>(), It.IsAny<CancellationToken>()))
            .Callback<ScoringPrompt, CancellationToken>((prompt, _) => added = prompt)
            .Returns(Task.CompletedTask);
        var jobs = new Mock<IJobRepository>();
        jobs.Setup(item => item.GetByIdAsync("job-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(JobWithApprovedRubric());
        var instructions = new Mock<IPromptGenerationInstructionRepository>();
        instructions.Setup(item => item.GetActiveAsync("job-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new PromptGenerationInstruction
            {
                Id = "job-instruction",
                JobId = "job-1",
                InstructionText = "job-specific instruction",
                ModelId = "passthrough-llm",
                ReasoningLevel = "medium",
                Status = "active",
            });
        var llm = new Mock<ILlmProxyService>();
        llm.Setup(item => item.SendPromptAsync(
                It.Is<string>(text => text.StartsWith("job-specific instruction", StringComparison.Ordinal)),
                It.IsAny<string>(),
                CurrentProfile,
                It.IsAny<CancellationToken>()))
            .ReturnsAsync("generated prompt");
        var reasoningModels = new Mock<IReasoningModelCatalog>();
        reasoningModels.Setup(item => item.ResolveForExecutionAsync(
                "passthrough-llm",
                "medium",
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(CurrentProfile);
        reasoningModels.Setup(item => item.ValidateAsync(
                "o3",
                "high",
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(CurrentProfile);

        await new GeneratePromptCommandHandler(
                prompts.Object, jobs.Object, llm.Object, instructions.Object,
                ProfileProvider(CurrentProfile).Object,
                reasoningModels.Object)
            .Handle(new GeneratePromptCommand("job-1", "author"), CancellationToken.None);

        added.Should().NotBeNull();
        added!.GenerationInstructionVersionId.Should().Be("job-instruction");
        added.ModelId.Should().Be(CurrentProfile.ModelId);
        added.ReasoningLevel.Should().Be(CurrentProfile.ReasoningLevel);
        added.GenerationMetadataJson.Should().Contain("\"GenerationInstructionScope\":\"job\"");
        added.PromptText.Should().Contain("## Output Contract (Mandatory)");
        reasoningModels.Verify(item => item.ResolveForExecutionAsync(
            "passthrough-llm",
            "medium",
            It.IsAny<CancellationToken>()), Times.Once);
        instructions.Verify(item => item.GetActiveAsync(
            null, It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task Generate_falls_back_to_active_system_instruction()
    {
        var prompts = new Mock<IScoringPromptRepository>();
        prompts.Setup(item => item.GetByJobIdAsync("job-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync([]);
        ScoringPrompt? added = null;
        prompts.Setup(item => item.AddAsync(It.IsAny<ScoringPrompt>(), It.IsAny<CancellationToken>()))
            .Callback<ScoringPrompt, CancellationToken>((prompt, _) => added = prompt)
            .Returns(Task.CompletedTask);
        var jobs = new Mock<IJobRepository>();
        jobs.Setup(item => item.GetByIdAsync("job-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(JobWithApprovedRubric());
        var instructions = new Mock<IPromptGenerationInstructionRepository>();
        instructions.Setup(item => item.GetActiveAsync("job-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync((PromptGenerationInstruction?)null);
        instructions.Setup(item => item.GetActiveAsync(null, It.IsAny<CancellationToken>()))
            .ReturnsAsync(new PromptGenerationInstruction
            {
                Id = "system-instruction",
                InstructionText = "system instruction",
                ModelId = CurrentProfile.ModelId,
                ReasoningLevel = CurrentProfile.ReasoningLevel,
                Status = "active",
            });
        var llm = new Mock<ILlmProxyService>();
        llm.Setup(item => item.SendPromptAsync(
                It.Is<string>(text => text.StartsWith("system instruction", StringComparison.Ordinal)),
                It.IsAny<string>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync("generated");

        await new GeneratePromptCommandHandler(
                prompts.Object, jobs.Object, llm.Object, instructions.Object,
                ProfileProvider(CurrentProfile).Object)
            .Handle(new GeneratePromptCommand("job-1", "author"), CancellationToken.None);

        added!.GenerationInstructionVersionId.Should().Be("system-instruction");
        added.GenerationMetadataJson.Should().Contain("\"GenerationInstructionScope\":\"system\"");
    }

    [Fact]
    public async Task Profile_guard_requires_test_evidence_for_the_prompt_profile()
    {
        var prompt = new ScoringPrompt
        {
            Id = "prompt-1",
            VersionNumber = 4,
            ModelId = "model-old",
            ReasoningLevel = "high",
            ApprovedModelId = "model-old",
            ApprovedReasoningLevel = "high",
        };
        var tests = new Mock<IPromptTestRunRepository>();
        tests.Setup(item => item.GetByPromptIdAsync("prompt-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync([
                new PromptTestRun
                {
                    Id = "test-old",
                    PromptId = "prompt-1",
                    Status = "approved",
                    ModelId = "model-old",
                    ReasoningLevel = "low",
                    ApprovedModelId = "model-old",
                    ApprovedReasoningLevel = "high",
                }
            ]);
        var guard = new PromptProfileGuard(ProfileProvider(CurrentProfile).Object, tests.Object);

        var status = await guard.GetStatusAsync(prompt);

        status.IsMatch.Should().BeFalse();
        status.HasExactProfileApprovedTest.Should().BeFalse();
        status.MismatchMessage.Should().Contain("Create a new prompt version");
        var action = () => guard.EnsureProductionReadyAsync(prompt);
        await action.Should().ThrowAsync<ScoringProfileMismatchException>();
    }

    [Fact]
    public async Task Production_approval_snapshots_exact_approved_test_profile()
    {
        var prompt = new ScoringPrompt
        {
            Id = "prompt-1",
            JobId = "job-1",
            VersionNumber = 5,
            ModelId = CurrentProfile.ModelId,
            ReasoningLevel = CurrentProfile.ReasoningLevel,
        };
        prompt.GenerationMetadataJson = BoundPrompt("prompt-1").GenerationMetadataJson;
        prompt.PromptText = ScoringPromptRubricBinding.AppendOutputContract(
            "score this candidate",
            ScoringPromptRubricBinding.Require(prompt));
        var prompts = new Mock<IScoringPromptRepository>();
        prompts.Setup(item => item.GetByIdAsync("prompt-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(prompt);
        prompts.Setup(item => item.GetByJobIdAsync("job-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync([prompt]);
        var tests = new Mock<IPromptTestRunRepository>();
        tests.Setup(item => item.GetByPromptIdAsync("prompt-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync([
                new PromptTestRun
                {
                    Id = "test-current",
                    PromptId = "prompt-1",
                    Status = "approved",
                    ModelId = CurrentProfile.ModelId,
                    ReasoningLevel = CurrentProfile.ReasoningLevel,
                    ApprovedModelId = CurrentProfile.ModelId,
                    ApprovedReasoningLevel = CurrentProfile.ReasoningLevel,
                    CompletedAt = DateTime.UtcNow,
                }
            ]);
        var events = new Mock<IProcessingEventRepository>();
        var jobs = JobRepository();

        await new ApprovePromptForProductionCommandHandler(
                prompts.Object, tests.Object, events.Object, jobs.Object, ProfileProvider(CurrentProfile).Object)
            .Handle(new ApprovePromptForProductionCommand("prompt-1", "reviewer"), CancellationToken.None);

        prompt.Status.Should().Be("production-approved");
        prompt.ApprovedTestRunId.Should().Be("test-current");
        prompt.ApprovedModelId.Should().Be(CurrentProfile.ModelId);
        prompt.ApprovedReasoningLevel.Should().Be(CurrentProfile.ReasoningLevel);
    }

    [Fact]
    public async Task Test_approval_snapshots_the_test_run_profile()
    {
        var testRun = new PromptTestRun
        {
            Id = "test-old",
            PromptId = "prompt-1",
            ModelId = "model-old",
            ReasoningLevel = "high",
            ApplicationIdsJson = "[]",
        };
        var prompt = BoundPrompt("prompt-1");
        var prompts = new Mock<IScoringPromptRepository>();
        prompts.Setup(item => item.GetByIdAsync(prompt.Id, It.IsAny<CancellationToken>()))
            .ReturnsAsync(prompt);
        var jobs = JobRepository();
        var tests = new Mock<IPromptTestRunRepository>();
        tests.Setup(item => item.GetByIdAsync("test-old", It.IsAny<CancellationToken>()))
            .ReturnsAsync(testRun);
        var handler = new ApprovePromptTestRunCommandHandler(
            tests.Object,
            Mock.Of<IApplicationRepository>(),
            Mock.Of<IProcessingEventRepository>(),
            prompts.Object,
            jobs.Object,
            ProfileProvider(CurrentProfile).Object);

        var result = await handler.Handle(
            new ApprovePromptTestRunCommand("test-old", "reviewer", null),
            CancellationToken.None);

        result.Status.Should().Be("approved");
        result.ApprovedModelId.Should().Be("model-old");
        result.ApprovedReasoningLevel.Should().Be("high");
    }

    [Fact]
    public async Task Production_approval_rejects_prompt_without_matching_test_evidence()
    {
        var prompt = new ScoringPrompt
        {
            Id = "prompt-old",
            JobId = "job-1",
            VersionNumber = 3,
            ModelId = "model-old",
            ReasoningLevel = CurrentProfile.ReasoningLevel,
        };
        prompt.GenerationMetadataJson = BoundPrompt(prompt.Id).GenerationMetadataJson;
        prompt.PromptText = ScoringPromptRubricBinding.AppendOutputContract(
            "score this candidate",
            ScoringPromptRubricBinding.Require(prompt));
        var prompts = new Mock<IScoringPromptRepository>();
        prompts.Setup(item => item.GetByIdAsync(prompt.Id, It.IsAny<CancellationToken>()))
            .ReturnsAsync(prompt);
        var testRuns = new Mock<IPromptTestRunRepository>();
        testRuns.Setup(item => item.GetByPromptIdAsync(
                prompt.Id,
                It.IsAny<CancellationToken>()))
            .ReturnsAsync([]);
        var handler = new ApprovePromptForProductionCommandHandler(
            prompts.Object,
            testRuns.Object,
            Mock.Of<IProcessingEventRepository>(),
            JobRepository().Object,
            ProfileProvider(CurrentProfile).Object);

        var action = () => handler.Handle(
            new ApprovePromptForProductionCommand(prompt.Id, "reviewer"),
            CancellationToken.None);

        await action.Should().ThrowAsync<ScoringProfileMismatchException>()
            .WithMessage("*no approved test run*");
        prompt.Status.Should().NotBe("production-approved");
    }

    private static Mock<IScoringProfileProvider> ProfileProvider(ScoringProfile profile)
    {
        var provider = new Mock<IScoringProfileProvider>();
        provider.SetupGet(item => item.Current).Returns(profile);
        return provider;
    }

    private static Job JobWithApprovedRubric()
        => new()
        {
            Id = "job-1",
            Title = "Engineer",
            Department = "Engineering",
            Organisation = "Example",
            CurrentConfigVersionId = "current-config",
            ConfigVersions =
            [
                new JobConfigVersion
                {
                    Id = "current-config",
                    JobId = "job-1",
                    VersionNumber = 1,
                    RubricApprovalStatus = "approved",
                    RubricJson = """[{"name":"Skills","weight":1,"description":"Match"}]""",
                    MustHavesJson = "[]",
                    DesiredCriteriaJson = "[]",
                }
            ],
        };

    private static Mock<IJobRepository> JobRepository()
    {
        var jobs = new Mock<IJobRepository>();
        var job = JobWithApprovedRubric();
        jobs.Setup(item => item.GetConfigVersionsAsync("job-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(job.ConfigVersions.ToList());
        return jobs;
    }

    private static ScoringPrompt BoundPrompt(string promptId)
    {
        var config = JobWithApprovedRubric().ConfigVersions.Single();
        var binding = new ScoringPromptRubricBinding(
            config.Id, config.VersionNumber, config.RubricJson, config.MustHavesJson, config.DesiredCriteriaJson);
        return new ScoringPrompt
        {
            Id = promptId,
            JobId = config.JobId,
            VersionNumber = 1,
            PromptText = ScoringPromptRubricBinding.AppendOutputContract("prompt", binding),
            GenerationMetadataJson = ScoringPromptRubricBinding.BindMetadata(null, config),
            ModelId = CurrentProfile.ModelId,
            ReasoningLevel = CurrentProfile.ReasoningLevel,
        };
    }
}
