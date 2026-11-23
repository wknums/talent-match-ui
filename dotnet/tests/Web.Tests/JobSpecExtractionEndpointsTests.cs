using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using FluentAssertions;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Moq;
using TalentMatch.Application.Common.Interfaces;
using TalentMatch.Application.JobExtraction.Services;
using TalentMatch.Domain.Entities;
using TalentMatch.Domain.Interfaces;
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
    [InlineData("/api/jobs/extract-spec", "profile")]
    [InlineData("/api/jobs/extract-spec", "transport")]
    [InlineData("/api/jobs/extract-spec", "persistence")]
    [InlineData("/api/jobs/extract-rubric", "profile")]
    [InlineData("/api/jobs/extract-rubric", "transport")]
    [InlineData("/api/jobs/extract-rubric", "persistence")]
    [InlineData("/api/admin/extraction-instructions/instruction-v1/validate", "profile")]
    [InlineData("/api/admin/extraction-instructions/instruction-v1/validate", "transport")]
    [InlineData("/api/admin/extraction-instructions/instruction-v1/validate", "persistence")]
    public async Task ExtractionFailure_LogsOriginalException_WithPublicCorrelationId(string endpoint, string failureStage)
    {
        var failure = new InvalidOperationException("Private provider or database diagnostic.");
        var models = new Mock<IReasoningModelCatalog>();
        var profile = models.Setup(service => service.ResolveForExecutionAsync(
            It.IsAny<string?>(), It.IsAny<string?>(), It.IsAny<CancellationToken>()));
        if (failureStage == "profile")
            profile.ThrowsAsync(failure);
        else
            profile.ReturnsAsync(new ScoringProfile("o3", "high"));

        var transport = new Mock<IJobSpecExtractionTransport>();
        var extraction = transport.Setup(service => service.ExtractAsync(
            It.IsAny<byte[]>(), It.IsAny<string>(), It.IsAny<string>(), It.IsAny<string>(),
            It.IsAny<string>(), It.IsAny<string>(), It.IsAny<CancellationToken>()));
        if (failureStage == "transport")
            extraction.ThrowsAsync(failure);
        else
            extraction.ReturnsAsync(TestFixture("valid-itemized-extraction.json"));

        var repository = new Mock<IJobSpecExtractionRepository>();
        repository.Setup(service => service.AddAsync(
            It.IsAny<JobSpecExtraction>(), It.IsAny<CancellationToken>())).ThrowsAsync(failure);

        var logger = new Mock<ILogger>();
        var loggerProvider = new Mock<ILoggerProvider>();
        loggerProvider.Setup(provider => provider.CreateLogger(It.IsAny<string>())).Returns(logger.Object);

        using var baseFactory = new ExtractionFactory(TestFixture("valid-itemized-extraction.json"));
        using var factory = baseFactory.WithWebHostBuilder(builder => builder.ConfigureServices(services =>
        {
            services.RemoveAll<IReasoningModelCatalog>();
            services.RemoveAll<IJobSpecExtractionTransport>();
            services.RemoveAll<IJobSpecExtractionRepository>();
            services.AddSingleton(models.Object);
            services.AddSingleton(transport.Object);
            services.AddSingleton(repository.Object);
            services.AddSingleton(loggerProvider.Object);
        }));
        using var client = factory.CreateClient(new WebApplicationFactoryClientOptions
        {
            AllowAutoRedirect = false,
            HandleCookies = true,
        });
        await LoginAsAdmin(client);

        var response = await client.PostAsJsonAsync(endpoint, new
        {
            FileName = "sample-spec.md",
            Content = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes("# private source document")),
            MimeType = "text/markdown",
        });

        response.StatusCode.Should().Be(HttpStatusCode.BadGateway);
        var body = await response.Content.ReadAsStringAsync();
        using var payload = JsonDocument.Parse(body);
        var correlationId = payload.RootElement.GetProperty("correlationId").GetString();
        correlationId.Should().NotBeNullOrWhiteSpace();
        response.Headers.GetValues("X-Correlation-ID").Single().Should().Be(correlationId);
        body.Should().NotContain(failure.Message).And.NotContain("private source document");
        logger.Verify(log => log.Log(
            LogLevel.Error,
            It.IsAny<EventId>(),
            It.Is<It.IsAnyType>((state, _) => state.ToString()!.Contains(correlationId!)),
            failure,
            It.IsAny<Func<It.IsAnyType, Exception?, string>>()), Times.Once);
        transport.Verify(service => service.ExtractAsync(
            It.IsAny<byte[]>(), It.IsAny<string>(), It.IsAny<string>(), It.IsAny<string>(),
            It.IsAny<string>(), It.IsAny<string>(), It.IsAny<CancellationToken>()),
            failureStage == "profile" ? Times.Never() : Times.Once());
        repository.Verify(service => service.AddAsync(
            It.IsAny<JobSpecExtraction>(), It.IsAny<CancellationToken>()),
            failureStage == "persistence" ? Times.Once() : Times.Never());
    }

    [Theory]
    [InlineData("/api/jobs/extract-spec", "AWR_SEQ_API_ENDPOINT is not configured.", HttpStatusCode.ServiceUnavailable)]
    [InlineData("/api/jobs/extract-rubric", "AWR_SEQ_API_ENDPOINT is not configured.", HttpStatusCode.ServiceUnavailable)]
    [InlineData("/api/jobs/extract-spec", "No active extraction instruction is available.", HttpStatusCode.ServiceUnavailable)]
    [InlineData("/api/jobs/extract-rubric", "No active extraction instruction is available.", HttpStatusCode.ServiceUnavailable)]
    [InlineData("/api/jobs/extract-spec", "Invalid base64 document content.", HttpStatusCode.BadRequest)]
    public async Task ExtractionFailure_PreservesExistingErrorClassification(
        string endpoint, string failureMessage, HttpStatusCode expectedStatus)
    {
        var models = new Mock<IReasoningModelCatalog>();
        models.Setup(service => service.ResolveForExecutionAsync(
            It.IsAny<string?>(), It.IsAny<string?>(), It.IsAny<CancellationToken>()))
            .ThrowsAsync(new InvalidOperationException(failureMessage));
        using var baseFactory = new ExtractionFactory(TestFixture("valid-itemized-extraction.json"));
        using var factory = baseFactory.WithWebHostBuilder(builder => builder.ConfigureServices(services =>
        {
            services.RemoveAll<IReasoningModelCatalog>();
            services.AddSingleton(models.Object);
        }));
        using var client = factory.CreateClient(new WebApplicationFactoryClientOptions
        {
            AllowAutoRedirect = false,
            HandleCookies = true,
        });
        await LoginAsAdmin(client);

        var response = await client.PostAsJsonAsync(endpoint, new
        {
            FileName = "sample-spec.md",
            Content = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes("# sample")),
            MimeType = "text/markdown",
        });

        response.StatusCode.Should().Be(expectedStatus);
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
        private SqliteConnection? _connection;

        public ExtractionFactory(string rawResponse)
        {
            _rawResponse = rawResponse;
        }

        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            builder.UseEnvironment("Testing");
            builder.ConfigureServices(services =>
            {
                services.RemoveAll<DbContextOptions<AppDbContext>>();
                services.RemoveAll<IJobSpecExtractionTransport>();
                services.RemoveAll<IReasoningModelCatalog>();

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
