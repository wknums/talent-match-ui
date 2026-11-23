using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using TalentMatch.Domain.Entities;
using TalentMatch.Infrastructure.Persistence;
using TalentMatch.Application.Common.Interfaces;
using TalentMatch.Domain.Interfaces;

namespace TalentMatch.Web.Tests;

public sealed class AdminTransitionEndpointsTests
{
    private const string TransitionId = "77777777-7777-4777-8777-777777777777";
    private const string Individual = "22222222-2222-2222-2222-222222222222";

    [Theory]
    [InlineData("incomplete")]
    [InlineData("not-direct")]
    [InlineData("disabled")]
    [InlineData("expired")]
    [InlineData("wrong-principal")]
    [InlineData("removed-before-receipt")]
    public async Task Group_candidate_requires_complete_current_direct_enabled_proof_even_at_final_read(string scenario)
    {
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true, DirectoryProvider = new InvalidGroupDirectory(scenario) };
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Add("X-Test-Auth", "new-unassigned");
        await StageAsync(factory);
        var response = await client.PostAsJsonAsync("/api/auth/admin-transition/verify", new { transitionId = TransitionId, candidateVersion = 3 });
        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        using var scope = factory.Services.CreateScope();
        Assert.Equal(0, await scope.ServiceProvider.GetRequiredService<AppDbContext>().VerificationReceipts.CountAsync());
    }

    [Theory]
    [InlineData("""{"transitionId":"77777777-7777-4777-8777-777777777777","candidateVersion":"3"}""")]
    [InlineData("""{"transitionId":"77777777-7777-4777-8777-777777777777","candidateVersion":0}""")]
    [InlineData("""{"transitionId":"not-uuid","candidateVersion":3}""")]
    [InlineData("null")]
    public async Task Invalid_request_shapes_are_400_not_server_errors(string json)
    {
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true };
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Add("X-Test-Auth", "new-unassigned");
        var response = await client.PostAsync("/api/auth/admin-transition/verify", new StringContent(json, System.Text.Encoding.UTF8, "application/json"));
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    private sealed class InvalidGroupDirectory(string scenario) : IDirectoryAdministrationEvidenceProvider
    {
        private int reads;
        public Task<DirectoryAdministrationEvidence> GetGroupEvidenceAsync(DirectoryAdministrationEvidenceRequest request, CancellationToken cancellationToken = default)
        {
            reads++;
            var now = DateTime.UtcNow;
            var direct = scenario == "not-direct" || scenario == "removed-before-receipt" && reads >= 4 ? Array.Empty<string>() : new[] { request.ActorObjectId };
            return Task.FromResult(new DirectoryAdministrationEvidence(request.TenantId,
                scenario == "wrong-principal" ? "wrong-group" : request.GroupObjectId, request.AuthorityVersion,
                request.ActorObjectId, now.AddSeconds(-1), now, scenario == "expired" ? now.AddSeconds(-1) : now.AddMinutes(2),
                scenario != "incomplete", true, scenario != "disabled", "Member", direct, direct));
        }
        public Task<IndividualDirectoryAdministrationEvidence> GetIndividualEvidenceAsync(IndividualDirectoryAdministrationEvidenceRequest request, CancellationToken cancellationToken = default) =>
            throw new InvalidOperationException("A group candidate must never use individual fallback.");
    }

    [Theory]
    [InlineData("valid")]
    [InlineData("wrong-actor")]
    [InlineData("missing-binding")]
    [InlineData("missing-claim")]
    [InlineData("disabled-directory")]
    [InlineData("disabled-local")]
    [InlineData("wrong-bootstrap")]
    [InlineData("missing-bootstrap")]
    [InlineData("expired-proof")]
    [InlineData("wrong-proof-version")]
    public async Task Individual_rollback_outside_prior_group_requires_exact_current_prerequisites(string scenario)
    {
        var directory = new IndividualDirectory(scenario);
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true, DirectoryProvider = directory };
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Add("X-Test-Auth", scenario == "missing-claim" ? "assigned" : "token-admin");
        await StageAsync(factory);
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var transition = await db.AdministrationTransitions.SingleAsync();
            var candidate = JsonSerializer.Deserialize<SystemAdministrationConfiguration>(transition.CandidateConfiguration)!;
            candidate.Mode = "individual"; candidate.GroupObjectId = null; candidate.SystemRoleGroupMappingId = null;
            candidate.LegacyIndividualObjectId = scenario == "wrong-actor" ? "77777777-7777-7777-7777-777777777777" : Individual;
            var json = JsonSerializer.SerializeToNode(candidate)!.AsObject();
            json["verificationRuntimes"] = JsonSerializer.SerializeToNode(new Dictionary<string, string> { ["stack-b"] = "administration-candidate-v1" });
            json["capabilityInventoryVersion"] = "admin-capabilities-v1";
            transition.CandidateConfiguration = json.ToJsonString();
            if (scenario != "missing-bootstrap")
                db.RoleAssignments.Add(new RoleAssignment { UserId = Individual, TenantId = candidate.TenantId, UserObjectId = Individual,
                    Source = "bootstrap", Role = "admin", ManagedTransitionId = scenario == "wrong-bootstrap" ? null : TransitionId,
                    ManagementSource = "deployment", UpdatedBy = "test" });
            if (scenario == "disabled-local") (await db.Users.SingleAsync(x => x.Id == Individual)).IsActive = false;
            await db.SaveChangesAsync();
        }
        var response = await client.PostAsJsonAsync("/api/auth/admin-transition/verify", new { transitionId = TransitionId, candidateVersion = 3 });
        Assert.Equal(scenario == "valid" ? HttpStatusCode.Created : HttpStatusCode.Forbidden, response.StatusCode);
        // Even restored bootstrap + direct Admin claim cannot bypass committed group mode.
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/dlq/")).StatusCode);
        using var finalScope = factory.Services.CreateScope();
        var finalDb = finalScope.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.Equal(2, (await finalDb.SystemAdministrationConfigurations.SingleAsync()).AuthorityVersion);
        Assert.Equal(scenario == "valid" ? 1 : 0, await finalDb.VerificationReceipts.CountAsync());
    }

    [Theory]
    [InlineData("preflight")]
    [InlineData("prepared")]
    [InlineData("failed")]
    [InlineData("rollback_pending")]
    [InlineData("rolled_back")]
    [InlineData("authority_committed")]
    [InlineData("retiring")]
    [InlineData("complete")]
    [InlineData("wrong-version")]
    [InlineData("wrong-runtime")]
    [InlineData("expired-lease")]
    public async Task Invalid_phase_version_runtime_and_interrupted_rollback_do_not_emit_receipts(string scenario)
    {
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true };
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Add("X-Test-Auth", "new-unassigned");
        await StageAsync(factory);
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var transition = await db.AdministrationTransitions.SingleAsync();
            if (scenario == "wrong-runtime") transition.CandidateConfiguration = transition.CandidateConfiguration.Replace("administration-candidate-v1", "incompatible");
            else if (scenario == "expired-lease") transition.LeaseExpiresAt = DateTime.UtcNow.AddSeconds(-1);
            else if (scenario != "wrong-version") transition.Phase = scenario;
            await db.SaveChangesAsync();
        }
        var response = await client.PostAsJsonAsync("/api/auth/admin-transition/verify",
            new { transitionId = TransitionId, candidateVersion = scenario == "wrong-version" ? 2 : 3 });
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
    }

    [Fact]
    public async Task No_token_is_unauthorized_and_neighbor_routes_never_gain_the_exception()
    {
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true };
        using var client = factory.CreateClient();
        var response = await client.PostAsJsonAsync("/api/auth/admin-transition/verify", new { transitionId = TransitionId, candidateVersion = 3 });
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        client.DefaultRequestHeaders.Add("X-Test-Auth", "token-admin");
        factory.GroupMembers.Remove(Individual);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/dlq/")).StatusCode);
        Assert.NotEqual(HttpStatusCode.Created, (await client.PostAsJsonAsync("/api/auth/admin-transition/verify/other", new { })).StatusCode);
    }

    private sealed class IndividualDirectory(string scenario) : IDirectoryAdministrationEvidenceProvider
    {
        public Task<DirectoryAdministrationEvidence> GetGroupEvidenceAsync(DirectoryAdministrationEvidenceRequest request, CancellationToken cancellationToken = default)
        {
            var now = DateTime.UtcNow;
            return Task.FromResult(new DirectoryAdministrationEvidence(request.TenantId, request.GroupObjectId, request.AuthorityVersion,
                request.ActorObjectId, now.AddSeconds(-1), now, now.AddMinutes(2), true, true, true, "Member", [], []));
        }
        public Task<IndividualDirectoryAdministrationEvidence> GetIndividualEvidenceAsync(IndividualDirectoryAdministrationEvidenceRequest request, CancellationToken cancellationToken = default)
        {
            var now = DateTime.UtcNow;
            return Task.FromResult(new IndividualDirectoryAdministrationEvidence(request.TenantId, request.ObjectId,
                scenario == "wrong-proof-version" ? 2 : request.AuthorityVersion, now.AddSeconds(-1), now,
                scenario == "expired-proof" ? now.AddSeconds(-1) : now.AddMinutes(2),
                scenario != "disabled-directory", "Member", scenario != "missing-binding"));
        }
    }

    [Fact]
    public async Task Token_only_candidate_returns_persisted_receipt_without_production_authority()
    {
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true };
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Add("X-Test-Auth", "new-unassigned");
        await StageAsync(factory);
        var response = await client.PostAsJsonAsync("/api/auth/admin-transition/verify", new { transitionId = TransitionId, candidateVersion = 3 });
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        var payload = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.False(payload.GetProperty("productionAuthorityGranted").GetBoolean());
        Assert.Equal("stack-b", payload.GetProperty("stack").GetString());
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.True(await db.VerificationReceipts.AnyAsync(x => x.Id == payload.GetProperty("receiptId").GetString()));
        Assert.Equal(2, (await db.SystemAdministrationConfigurations.SingleAsync()).AuthorityVersion);
        Assert.DoesNotContain("directMember", payload.ToString());
        Assert.DoesNotContain("sqlBootstrap", payload.ToString());
    }

    [Theory]
    [InlineData("actorObjectId")]
    [InlineData("mode")]
    [InlineData("sqlBootstrapPassed")]
    [InlineData("evidence")]
    public async Task Extra_authority_fields_are_rejected(string field)
    {
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true };
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Add("X-Test-Auth", "new-unassigned");
        var response = await client.PostAsJsonAsync("/api/auth/admin-transition/verify",
            new Dictionary<string, object> { ["transitionId"] = TransitionId, ["candidateVersion"] = 3, [field] = true });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    internal static async Task StageAsync(EntraAuthEndpointsTests.EntraAuthFactory factory)
    {
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var candidate = await db.SystemAdministrationConfigurations.AsNoTracking().SingleAsync();
        candidate.AuthorityVersion = 3;
        // Metadata belongs to the immutable pending descriptor, never the request.
        var json = JsonSerializer.SerializeToNode(candidate)!.AsObject();
        json["verificationRuntimes"] = JsonSerializer.SerializeToNode(new Dictionary<string, string> { ["stack-b"] = "administration-candidate-v1" });
        json["capabilityInventoryVersion"] = "admin-capabilities-v1";
        db.AdministrationTransitions.Add(new AdministrationTransition {
            Id = TransitionId, TargetKey = "synthetic-test/synthetic-sql", DesiredFingerprint = "synthetic",
            CandidateConfiguration = json.ToJsonString(), CandidateVersion = 3, CommittedVersion = 2,
            Phase = "sql_switched", LeaseOwner = "operator", FencingToken = 1,
            LeaseExpiresAt = DateTime.UtcNow.AddMinutes(2), StartedAt = DateTime.UtcNow, UpdatedAt = DateTime.UtcNow,
            ActorId = "operator", CorrelationId = Guid.NewGuid().ToString()
        });
        await db.SaveChangesAsync();
    }
}
