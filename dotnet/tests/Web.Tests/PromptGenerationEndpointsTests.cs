using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text.Json;
using FluentAssertions;
using MediatR;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Moq;
using TalentMatch.Application.Common.Interfaces;
using TalentMatch.Application.Prompts.Commands;
using TalentMatch.Application.Prompts.Services;
using TalentMatch.Domain.Entities;
using TalentMatch.Domain.Interfaces;
using TalentMatch.Web.Server.Endpoints;

namespace TalentMatch.Web.Tests;

public sealed class PromptGenerationEndpointsTests
{
    [Fact]
    public async Task Generate_CurrentRubricRequired_ReturnsConflictWithActionableMessage()
    {
        var mediator = new Mock<ISender>();
        const string message = "Approve the current rubric in Edit Job before generating a prompt.";
        mediator.Setup(sender => sender.Send(
                It.IsAny<GeneratePromptCommand>(), It.IsAny<CancellationToken>()))
            .ThrowsAsync(new PromptGenerationRubricException(message));
        await using var app = await StartHostAsync(mediator.Object);
        using var client = app.GetTestClient();

        using var response = await client.PostAsJsonAsync("/api/jobs/job-1/prompts/generate",
            new { modelId = "o3", reasoningLevel = "high" });

        response.StatusCode.Should().Be(HttpStatusCode.Conflict);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("error").GetString().Should().Be("current_rubric_required");
        body.GetProperty("message").GetString().Should().Be(message);
    }

    [Fact]
    public async Task Generate_Success_PreservesActorProfileAndCreatedResponse()
    {
        var mediator = new Mock<ISender>();
        mediator.Setup(sender => sender.Send(
                It.Is<GeneratePromptCommand>(command =>
                    command.JobId == "job-1" && command.Author == "test-user"
                    && command.ModelId == "test-model" && command.ReasoningLevel == "medium"),
                It.IsAny<CancellationToken>()))
            .ReturnsAsync(new ScoringPrompt { Id = "prompt-1", JobId = "job-1", PromptText = "Generated" });
        await using var app = await StartHostAsync(mediator.Object);
        using var client = app.GetTestClient();

        using var response = await client.PostAsJsonAsync("/api/jobs/job-1/prompts/generate",
            new { modelId = "test-model", reasoningLevel = "medium" });

        response.StatusCode.Should().Be(HttpStatusCode.Created);
        response.Headers.Location!.OriginalString.Should().Be("/api/jobs/job-1/prompts/prompt-1");
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("promptText").GetString().Should().Be("Generated");
    }

    [Fact]
    public async Task Generate_OutsideEntraJobScope_ReturnsForbiddenBeforeDispatch()
    {
        var mediator = new Mock<ISender>(MockBehavior.Strict);
        await using var app = await StartHostAsync(mediator.Object, entra: true);
        using var client = app.GetTestClient();

        using var response = await client.PostAsJsonAsync("/api/jobs/job-1/prompts/generate",
            new { modelId = "o3", reasoningLevel = "high" });

        response.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        mediator.VerifyNoOtherCalls();
    }

    private static async Task<WebApplication> StartHostAsync(ISender mediator, bool entra = false)
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["APP_AUTH_MODE"] = entra ? "entra" : "simple",
        });
        builder.Services.AddAuthorization();
        builder.Services.AddSingleton(mediator);
        builder.Services.AddSingleton(Mock.Of<IScoringProfileProvider>());
        builder.Services.AddSingleton(Mock.Of<IReasoningModelCatalog>());
        builder.Services.AddSingleton(Mock.Of<IPromptProfileGuard>());
        var currentUser = new Mock<ICurrentUserService>();
        currentUser.Setup(service => service.GetAuthorizationStateAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync(new CurrentAuthorizationState(
                new CurrentEntraClaims(
                    "tenant", "user", "user", "User", "user@example.com",
                    DateTimeOffset.UtcNow, new HashSet<string>(), new HashSet<string>()),
                null, [], [], [], [], "tenant", null));
        var jobs = new Mock<IJobRepository>();
        jobs.Setup(repository => repository.GetByIdAsync("job-1", It.IsAny<CancellationToken>()))
            .ReturnsAsync(new Job
            {
                Id = "job-1",
                OrganizationId = "55555555-5555-4555-8555-555555555555",
                DepartmentId = "77777777-7777-4777-8777-777777777777",
            });
        builder.Services.AddSingleton(currentUser.Object);
        builder.Services.AddSingleton(jobs.Object);
        builder.Services.AddSingleton(Mock.Of<IOrganizationRepository>());
        builder.Services.AddSingleton(Mock.Of<IApplicationRepository>());
        builder.Services.AddSingleton(Mock.Of<IScoringPromptRepository>());
        builder.Services.AddSingleton(Mock.Of<IPromptTestRunRepository>());
        var app = builder.Build();
        app.Use((context, next) =>
        {
            context.User = new ClaimsPrincipal(new ClaimsIdentity(
                [new Claim(ClaimTypes.NameIdentifier, "test-user")], "test"));
            return next(context);
        });
        app.UseAuthorization();
        app.MapPromptEndpoints();
        await app.StartAsync();
        return app;
    }
}
