using System.Net;
using System.Text;
using System.Text.Json;
using FluentAssertions;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using TalentMatch.Application.Common.Interfaces;
using TalentMatch.Application.Common.Services;
using TalentMatch.Application.Prompts.Services;
using TalentMatch.Domain.Entities;
using TalentMatch.Domain.Entities.BulkScoringRequests;
using TalentMatch.Domain.Interfaces;
using TalentMatch.Infrastructure.Persistence;
using TalentMatch.Infrastructure.Persistence.Repositories;
using TalentMatch.Infrastructure.Services;
using ApplicationEntity = TalentMatch.Domain.Entities.Application;

namespace TalentMatch.Infrastructure.Tests;

[CollectionDefinition("Platform scoring environment", DisableParallelization = true)]
public sealed class PlatformScoringEnvironmentCollection;

[Collection("Platform scoring environment")]
public sealed class PlatformScoringServiceTests
{
    [Theory]
    [InlineData("valid")]
    [InlineData("case-variant")]
    [InlineData("extra-gate")]
    [InlineData("extra-category")]
    [InlineData("missing-category")]
    [InlineData("duplicate-category")]
    public async Task Poll_UsesThePromptBoundRubricAndRecordsOnlyValidActiveResults(string scenario)
    {
        var oldEndpoint = Environment.GetEnvironmentVariable("AWR_PLATFORM_API_ENDPOINT");
        Environment.SetEnvironmentVariable("AWR_PLATFORM_API_ENDPOINT", "https://platform.invalid");
        try
        {
            await using var connection = new SqliteConnection("Data Source=:memory:");
            await connection.OpenAsync();
            await using var provider = new ServiceCollection()
                .AddDbContext<AppDbContext>(options => options.UseSqlite(connection))
                .AddScoped<IApplicationRepository, ApplicationRepository>()
                .AddScoped<IJobRepository, JobRepository>()
                .AddScoped<IScoringPromptRepository, ScoringPromptRepository>()
                .AddScoped<IScoringBatchRepository, ScoringBatchRepository>()
                .AddScoped<IApplicationScoringFinalizer, ApplicationScoringFinalizer>()
                .BuildServiceProvider();

            var job = new Job { Id = "job", Title = "Job", CurrentConfigVersionId = "current" };
            var bound = new JobConfigVersion
            {
                Id = "bound", JobId = job.Id, VersionNumber = 1, RubricApprovalStatus = "approved",
                RubricJson = """[{"name":"Technical","weight":0.75},{"name":"Communication","weight":0.25}]""",
                MustHavesJson = """["Basic literacy"]""", LonglistThreshold = 65
            };
            var current = new JobConfigVersion
            {
                Id = "current", JobId = job.Id, VersionNumber = 2, RubricApprovalStatus = "approved",
                RubricJson = """[{"name":"Technical","weight":1}]""",
                MustHavesJson = """["Basic literacy","Equipment experience"]""", LonglistThreshold = 90
            };
            var binding = new ScoringPromptRubricBinding(
                bound.Id, bound.VersionNumber, bound.RubricJson, bound.MustHavesJson, bound.DesiredCriteriaJson);
            var prompt = new ScoringPrompt
            {
                Id = "prompt", JobId = job.Id, Status = "production-approved",
                PromptText = ScoringPromptRubricBinding.AppendOutputContract("Score the candidate", binding),
                GenerationMetadataJson = ScoringPromptRubricBinding.BindMetadata(null, bound)
            };
            var application = new ApplicationEntity { Id = "application", JobId = job.Id, Status = "Scoring" };
            var document = new ApplicationDocument { Id = "document", ApplicationId = application.Id, FileName = "cv.pdf" };
            var request = new BulkScoringRequest
            {
                JobId = job.Id, OwnerActorId = "actor", Status = BulkRequestStatus.Active,
                SourceKind = BulkSourceKind.SharePoint, CapturedScoringConfigVersionId = current.Id,
                MaxFilesPerRequest = 2, MaxBytesPerFile = 100, MaxTotalBytes = 1_048_576,
                DiscoveryStepMaxFiles = 2, DiscoveryStepMaxEntries = 2, DiscoveryStepMaxSeconds = 1
            };
            var active = new BulkScoringItem
            {
                RequestId = request.Id, SourceDriveItemId = "active", Status = BulkItemStatus.Scoring,
                ScoringConfigVersionId = current.Id, HandedOffAt = DateTime.UtcNow
            };
            var historical = new BulkScoringItem
            {
                RequestId = request.Id, SourceDriveItemId = "historical", Status = BulkItemStatus.Completed,
                ScoringConfigVersionId = current.Id, HandedOffAt = DateTime.UtcNow
            };
            active.LinkApplication(application.Id, document.Id, DateTime.UtcNow);
            historical.LinkApplication(application.Id, document.Id, DateTime.UtcNow);
            var batch = new ScoringBatch
            {
                Id = "batch", JobId = job.Id, PromptVersionId = prompt.Id, RunCount = 1,
                ApplicationIdsJson = """["application"]""", PollUrl = "/batch/status", Status = "submitted"
            };

            await using (var setup = provider.CreateAsyncScope())
            {
                var db = setup.ServiceProvider.GetRequiredService<AppDbContext>();
                await db.Database.EnsureCreatedAsync();
                db.AddRange(job, bound, current, prompt, application, document, request, active, historical, batch);
                await db.SaveChangesAsync();
            }

            var criteria = scenario == "extra-gate"
                ? new[] { "Basic literacy", "Equipment experience" }
                : ["Basic literacy"];
            var categories = new[]
            {
                new { name = "Technical", weight = 0.01, score = 80 },
                new { name = "Communication", weight = 0.99, score = 40 }
            }.ToList();
            if (scenario == "case-variant")
            {
                categories[0] = new { name = "technical", weight = 0.01, score = 80 };
                categories[1] = new { name = "COMMUNICATION", weight = 0.99, score = 40 };
            }
            else if (scenario == "extra-category")
                categories.Add(new { name = "Other", weight = 0.01, score = 90 });
            else if (scenario == "missing-category")
                categories.RemoveAt(1);
            else if (scenario == "duplicate-category")
                categories.Add(new { name = "TECHNICAL", weight = 0.01, score = 90 });

            var response = JsonSerializer.Serialize(new
            {
                status = "completed",
                result = new
                {
                    cvs = new[]
                    {
                        new
                        {
                            applicationId = application.Id,
                            runs = new[]
                            {
                                new
                                {
                                    overall_score = 99,
                                    category_scores = categories,
                                    must_have_requirements = new
                                    {
                                        passed = true,
                                        details = new { entries = criteria.Select(criterion => new { criterion, passed = true }) }
                                    }
                                }
                            }
                        }
                    }
                }
            });
            using var client = new HttpClient(new StubPlatformHandler(response));
            var service = new PlatformScoringService(
                client, provider.GetRequiredService<IServiceScopeFactory>(), new InlineBlobStore(),
                NullLogger<PlatformScoringService>.Instance);

            (await service.PollBatchAsync(batch)).Status.Should().Be(PlatformPollStatus.Completed);

            await using var verification = provider.CreateAsyncScope();
            var dbVerify = verification.ServiceProvider.GetRequiredService<AppDbContext>();
            var savedActive = await dbVerify.BulkScoringItems.AsNoTracking().SingleAsync(item => item.Id == active.Id);
            var savedHistory = await dbVerify.BulkScoringItems.AsNoTracking().SingleAsync(item => item.Id == historical.Id);
            var savedApplication = await dbVerify.Applications.AsNoTracking().SingleAsync();
            savedHistory.ScoringConfigVersionId.Should().Be(current.Id);
            if (scenario is not ("valid" or "case-variant"))
            {
                savedActive.ScoringConfigVersionId.Should().Be(current.Id);
                savedApplication.Status.Should().Be("ScoringFailed");
                (await dbVerify.ScoringRuns.CountAsync()).Should().Be(0);
            }
            else
            {
                savedActive.ScoringConfigVersionId.Should().Be(bound.Id);
                savedApplication.Status.Should().Be("Completed");
                savedApplication.FinalDecision.Should().Be("Eligible");
                savedApplication.FinalScore.Should().Be(70, "the prompt's frozen 75/25 weights are authoritative");
                (await dbVerify.ScoringRuns.SingleAsync()).PromptVersion.Should().Be(prompt.Id);
            }
        }
        finally
        {
            Environment.SetEnvironmentVariable("AWR_PLATFORM_API_ENDPOINT", oldEndpoint);
        }
    }

    private sealed class StubPlatformHandler(string response) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(response, Encoding.UTF8, "application/json")
            });
    }
}
