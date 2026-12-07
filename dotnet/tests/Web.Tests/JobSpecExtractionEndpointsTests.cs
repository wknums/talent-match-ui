using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using FluentAssertions;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Moq;
using TalentMatch.Application.Common.Interfaces;
using TalentMatch.Application.JobExtraction.Services;
using TalentMatch.Application.Prompts.Commands;
using TalentMatch.Domain.Entities;
using TalentMatch.Infrastructure.Persistence;

namespace TalentMatch.Web.Tests;

public sealed class JobSpecExtractionEndpointsTests
{
    [Fact]
    public async Task ExtractSpec_ReturnsRubricV2_AndPersistsExtractionRecord()
    {
        using var factory = new ExtractionFactory(TestFixture("valid-itemized-extraction.json"));
        using var client = factory.CreateAuthenticatedClient();

        await LoginAsAdmin(client);

        var response = await client.PostAsJsonAsync("/api/jobs/extract-spec", new
        {
            FileName = "sample-spec.md",
            Content = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes("# sample")),
            MimeType = "text/markdown",
        });

        response.StatusCode.Should().Be(HttpStatusCode.OK);
        var payload = await response.Content.ReadFromJsonAsync<JsonElement>();
        payload.GetProperty("validationStatus").GetString().Should().Be("valid");
        payload.GetProperty("title").GetString().Should().Be("Senior Data Platform Engineer");
        payload.GetProperty("rubric").GetProperty("schemaVersion").GetString().Should().Be("rubric-v2");

        await using var scope = factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var extraction = await db.JobSpecExtractions.SingleAsync();
        extraction.ValidationStatus.Should().Be("valid");
        extraction.ProtectedContractVersion.Should().Be("extraction-rubric-v1");
        extraction.SourceFileName.Should().Be("sample-spec.md");
    }

    [Fact]
    public async Task ExtractSpec_ReturnsUnprocessableEntity_ForInvalidContractOutput()
    {
        using var factory = new ExtractionFactory(TestFixture("invalid-weight-total.json"));
        using var client = factory.CreateAuthenticatedClient();

        await LoginAsAdmin(client);

        var response = await client.PostAsJsonAsync("/api/jobs/extract-spec", new
        {
            FileName = "sample-spec.md",
            Content = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes("# sample")),
            MimeType = "text/markdown",
        });

        response.StatusCode.Should().Be(HttpStatusCode.UnprocessableEntity);
        var payload = await response.Content.ReadFromJsonAsync<JsonElement>();
        payload.GetProperty("error").GetString().Should().Be("validation_failed");
        payload.GetProperty("correlationId").GetString().Should().NotBeNullOrWhiteSpace();
        response.Headers.GetValues("X-Correlation-ID").Single().Should().Be(payload.GetProperty("correlationId").GetString());
        payload.GetProperty("validationStatus").GetString().Should().Be("invalid");
        payload.GetProperty("validationFindings")
            .EnumerateArray()
            .Select(item => item.GetProperty("code").GetString())
            .Should()
            .Contain("invalid_weight_total");
    }

    [Theory]
    [InlineData("approved", false, "default")]
    [InlineData("approved", true, "default")]
    [InlineData("approved", false, "system")]
    [InlineData("approved", true, "system")]
    [InlineData("approved", false, "job")]
    [InlineData("approved", true, "job")]
    [InlineData("draft", true, "job")]
    public async Task EditedRubric_GenerationUsesSavedRequirementTypesOrRequiresApproval(
        string approvalStatus, bool reclassifyAll, string instructionScope)
    {
        string? generationContext = null;
        string? generationInstruction = null;
        var llm = new Mock<ILlmProxyService>(MockBehavior.Strict);
        llm.Setup(service => service.SendPromptAsync(
                It.IsAny<string>(), It.IsAny<string>(), It.IsAny<ScoringProfile>(), It.IsAny<CancellationToken>()))
            .Callback<string, string, ScoringProfile, CancellationToken>((instruction, context, _, _) =>
            {
                generationInstruction = instruction;
                generationContext = context;
            })
            .ReturnsAsync("Evaluate using the current approved rubric.");
        using var factory = new ExtractionFactory("", llm.Object);
        using var client = factory.CreateAuthenticatedClient();
        await LoginAsAdmin(client);

        var rubric = JsonNode.Parse("""
            {
              "schemaVersion":"rubric-v2",
              "categories":[{"id":"skills","name":"Skills","weight":1,"description":"SQL and Python required","order":0}],
              "items":[
                {"id":"sql","categoryId":"skills","text":"SQL","requirementType":"must_have","order":0,"sourceText":"Mandatory SQL"},
                {"id":"python","categoryId":"skills","text":"Python","requirementType":"must_have","order":1,"sourceText":"Mandatory Python"}
              ]
            }
            """)!;
        var original = new JobConfigVersion
        {
            Id = "config-original", JobId = "job-1", RubricApprovalStatus = "approved",
            RubricJson = rubric.ToJsonString(), MustHavesJson = """["SQL","Python"]"""
        };
        await using (var scope = factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            await db.PromptGenerationInstructions.ExecuteUpdateAsync(setters =>
                setters.SetProperty(instruction => instruction.Status, "inactive"));
            db.Jobs.Add(new Job
            {
                Id = "job-1", JobCode = "JOB-1", Title = "Engineer", Department = "Engineering",
                Organisation = "Example", CurrentConfigVersionId = original.Id, ConfigVersions = [original]
            });
            if (instructionScope is "system" or "job")
            {
                db.PromptGenerationInstructions.AddRange(
                    new PromptGenerationInstruction
                    {
                        Id = "system-old", VersionNumber = 1, Status = "inactive",
                        InstructionText = "Retired system instruction."
                    },
                    new PromptGenerationInstruction
                    {
                        Id = "system-updated", VersionNumber = 2, Status = "active",
                        InstructionText = "Updated system instruction. Example: two mandatory gates, SQL and Python.",
                        ModelId = "o3", ReasoningLevel = "high"
                    });
            }
            if (instructionScope == "job")
                db.PromptGenerationInstructions.Add(new PromptGenerationInstruction
                {
                    Id = "job-custom", JobId = "job-1", VersionNumber = 1, Status = "active",
                    InstructionText = "Custom job instruction. Example: two mandatory gates, SQL and Python.",
                    ModelId = "o3", ReasoningLevel = "high"
                });
            await db.SaveChangesAsync();
        }

        rubric["items"]![0]!["requirementType"] = "desired";
        if (reclassifyAll)
            rubric["items"]![1]!["requirementType"] = "desired";
        var update = await client.PutAsJsonAsync("/api/jobs/job-1/config", new
        {
            RubricJson = rubric.ToJsonString(),
            MustHavesJson = original.MustHavesJson,
            DesiredCriteriaJson = "[]",
            ScoringRunCount = 3, AggregationStrategy = "median",
            LonglistThreshold = 70, ShortlistThreshold = 85, VarianceThreshold = 15,
            ExpectedConfigVersionId = original.Id, RubricApprovalStatus = approvalStatus
        });
        update.StatusCode.Should().Be(HttpStatusCode.OK);
        var edited = await client.GetFromJsonAsync<JsonElement>("/api/jobs/job-1/config");
        edited.GetProperty("rubricJson").GetString().Should().Be(rubric.ToJsonString());

        var response = await client.PostAsJsonAsync("/api/jobs/job-1/prompts/generate",
            new { ModelId = "o3", ReasoningLevel = "high" });
        if (approvalStatus == "draft")
        {
            response.StatusCode.Should().Be(HttpStatusCode.Conflict);
            var error = await response.Content.ReadFromJsonAsync<JsonElement>();
            error.GetProperty("error").GetString().Should().Be("current_rubric_required");
            error.GetProperty("message").GetString().Should().Contain("Approve the current rubric");
            generationContext.Should().BeNull();
        }
        else
        {
            response.StatusCode.Should().Be(HttpStatusCode.Created);
            using var context = JsonDocument.Parse(generationContext!);
            context.RootElement.GetProperty("jobConfigVersionId").GetString()
                .Should().Be(edited.GetProperty("id").GetString());
            context.RootElement.GetProperty("mustHaves").GetArrayLength().Should().Be(reclassifyAll ? 0 : 1);
            context.RootElement.GetProperty("desiredCriteria").GetArrayLength().Should().Be(reclassifyAll ? 2 : 1);
            var prompt = await response.Content.ReadFromJsonAsync<JsonElement>();
            var expectedInstruction = instructionScope switch
            {
                "system" => "Updated system instruction.",
                "job" => "Custom job instruction.",
                _ => GeneratePromptCommandHandler.DefaultGenerationInstruction
            };
            generationInstruction.Should().StartWith(expectedInstruction).And.NotContain("Retired system instruction.");
            if (instructionScope == "job")
                generationInstruction.Should().NotContain("Updated system instruction.");
            var expectedInstructionId = instructionScope switch
            {
                "system" => "system-updated",
                "job" => "job-custom",
                _ => null
            };
            prompt.GetProperty("generationInstructionVersionId").GetString().Should().Be(expectedInstructionId);
            prompt.GetProperty("promptText").GetString()
                .Should().Contain($"There are exactly {(reclassifyAll ? 0 : 1)} must-have eligibility gates")
                .And.NotContain("Mandatory SQL").And.NotContain("Mandatory Python");
        }
    }

    private static string TestFixture(string fileName)
        => File.ReadAllText(Path.Combine(FindRepositoryRoot(), "specs", "001-dynamic-rubric-editor", "contracts", "fixtures", fileName));

    private static string FindRepositoryRoot()
    {
        foreach (var start in new[] { Directory.GetCurrentDirectory(), AppContext.BaseDirectory })
        {
            var directory = new DirectoryInfo(start);
            while (directory is not null)
            {
                if (File.Exists(Path.Combine(directory.FullName, "package.json"))
                    && Directory.Exists(Path.Combine(directory.FullName, "dotnet")))
                    return directory.FullName;

                directory = directory.Parent;
            }
        }

        throw new DirectoryNotFoundException("Could not locate the repository root.");
    }

    private static async Task LoginAsAdmin(HttpClient client)
    {
        var response = await client.PostAsJsonAsync("/api/auth/login", new { Username = "admin", Password = "adm1n99" });
        response.StatusCode.Should().Be(HttpStatusCode.OK);
    }

    private sealed class ExtractionFactory : WebApplicationFactory<Program>
    {
        private readonly string _rawResponse;
        private readonly ILlmProxyService? _llm;
        private SqliteConnection? _connection;

        public ExtractionFactory(string rawResponse, ILlmProxyService? llm = null)
        {
            _rawResponse = rawResponse;
            _llm = llm;
        }

        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            builder.UseEnvironment("Testing");
            builder.ConfigureServices(services =>
            {
                services.RemoveAll<DbContextOptions<AppDbContext>>();
                services.RemoveAll<IJobSpecExtractionTransport>();
                services.RemoveAll<IReasoningModelCatalog>();
                if (_llm is not null)
                {
                    services.RemoveAll<ILlmProxyService>();
                    services.AddSingleton(_llm);
                }

                _connection = new SqliteConnection("Data Source=:memory:");
                _connection.Open();
                services.AddDbContext<AppDbContext>(options => options.UseSqlite(_connection));
                services.AddSingleton<IJobSpecExtractionTransport>(new StubTransport(_rawResponse));
                services.AddSingleton<IReasoningModelCatalog>(new StubReasoningModelCatalog());

                using var provider = services.BuildServiceProvider();
                using var scope = provider.CreateScope();
                var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
                db.Database.EnsureCreated();
                db.Users.Add(new User
                {
                    Username = "admin",
                    Role = "admin",
                    FullName = "Administrator",
                    Department = "all",
                    PasswordHash = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes("adm1n99"))),
                });
                db.ExtractionInstructionVersions.Add(new ExtractionInstructionVersion
                {
                    Id = "instruction-v1",
                    VersionNumber = 1,
                    InstructionText = "Extract every requirement as an item.",
                    ModelId = "o3",
                    ReasoningLevel = "high",
                    ProtectedContractVersion = "extraction-rubric-v1",
                    Status = "active",
                    ValidationStatus = "valid",
                    ValidationFindingsJson = "[]",
                    CreatedBy = "seed",
                    ActivatedBy = "seed",
                    ActivatedAt = DateTime.UtcNow,
                });
                db.SaveChanges();
            });
        }

        public HttpClient CreateAuthenticatedClient() => CreateClient(new WebApplicationFactoryClientOptions
        {
            AllowAutoRedirect = false,
            HandleCookies = true,
        });

        protected override void Dispose(bool disposing)
        {
            base.Dispose(disposing);
            _connection?.Dispose();
        }
    }

    private sealed class StubTransport : IJobSpecExtractionTransport
    {
        private readonly string _rawResponse;

        public StubTransport(string rawResponse)
        {
            _rawResponse = rawResponse;
        }

        public Task<string> ExtractAsync(
            byte[] documentBytes,
            string fileName,
            string mimeType,
            string prompt,
            CancellationToken cancellationToken = default)
            => Task.FromResult(_rawResponse);
    }

    private sealed class StubReasoningModelCatalog : IReasoningModelCatalog
    {
        public Task<ReasoningModelsResponse> GetAsync(
            CancellationToken cancellationToken = default)
            => Task.FromResult(new ReasoningModelsResponse(
                "o3",
                "high",
                ["low", "medium", "high"],
                [new ReasoningModelOption("reason01", "o3", true)]));

        public Task<ScoringProfile> ResolveForExecutionAsync(
            string? modelId,
            string? reasoningEffort,
            CancellationToken cancellationToken = default)
            => Task.FromResult(new ScoringProfile(
                string.IsNullOrWhiteSpace(modelId) ? "o3" : modelId,
                string.IsNullOrWhiteSpace(reasoningEffort) ? "high" : reasoningEffort));

        public Task<ScoringProfile> ValidateAsync(
            string modelId,
            string reasoningEffort,
            CancellationToken cancellationToken = default)
            => Task.FromResult(new ScoringProfile(modelId, reasoningEffort));
    }
}
