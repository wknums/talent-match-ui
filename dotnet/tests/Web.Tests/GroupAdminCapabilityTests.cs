using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using TalentMatch.Infrastructure.Persistence;
using TalentMatch.Domain.Entities;
using Microsoft.AspNetCore.Routing;
using Moq;
using TalentMatch.Application.Common.Interfaces;
using System.Security.Claims;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using TalentMatch.Domain.Interfaces;
using TalentMatch.Infrastructure.Services;

namespace TalentMatch.Web.Tests;

public sealed class GroupAdminCapabilityTests
{
    [Fact]
    public async Task Before_product_middleware_neither_current_user_nor_AdminOnly_trusts_a_compatibility_claim()
    {
        var http = new DefaultHttpContext { User = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim(ClaimTypes.Role, "admin")], "synthetic")) };
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { ["APP_AUTH_MODE"] = "entra" }).Build();
        var current = new CurrentUserService(new HttpContextAccessor { HttpContext = http },
            Mock.Of<IUserRepository>(), Mock.Of<IOrganizationRepository>(), Mock.Of<IRoleAssignmentRepository>(), config);
        Assert.False(current.IsAdmin);
        Assert.Null(current.Role);
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true };
        using var client = factory.CreateClient();
        using var scope = factory.Services.CreateScope();
        var authorization = scope.ServiceProvider.GetRequiredService<IAuthorizationService>();
        Assert.False((await authorization.AuthorizeAsync(http.User, http, "AdminOnly")).Succeeded);
    }
    [Fact]
    public void Malformed_populated_desired_group_never_starts_an_individual_fallback()
    {
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true, DesiredGroup = "not-a-group-id" };
        var error = Assert.Throws<InvalidOperationException>(() => factory.CreateClient());
        Assert.Contains("no individual fallback", error.Message);
    }
    [Fact]
    public async Task Valid_desired_candidate_cannot_replace_the_committed_generation()
    {
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true,
            DesiredGroup = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" };
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Add("X-Test-Auth", "new-unassigned");
        using var me = JsonDocument.Parse(await (await client.GetAsync("/api/auth/me")).Content.ReadAsStringAsync());
        Assert.Equal("admin", me.RootElement.GetProperty("globalRole").GetString());
        Assert.Equal(2, me.RootElement.GetProperty("authorityVersion").GetInt32());
    }
    internal const string ForeignOrg = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    internal const string ForeignDept = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    internal const string ForeignJob = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    internal static async Task SeedForeignAsync(EntraAuthEndpointsTests.EntraAuthFactory factory)
    {
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        db.Organizations.Add(new Organization { Id = ForeignOrg, Name = "Foreign", UpdatedBy = "test" });
        db.Departments.Add(new Department { Id = ForeignDept, OrganizationId = ForeignOrg, Name = "Foreign", UpdatedBy = "test" });
        db.Jobs.Add(new Job { Id = ForeignJob, JobCode = "FOREIGN", OrganizationId = ForeignOrg, DepartmentId = ForeignDept });
        await db.SaveChangesAsync();
    }
    [Fact]
    public async Task Complete_registered_inventory_works_without_personal_or_scoped_Admin_grants()
    {
        var models = new Mock<IReasoningModelCatalog>();
        models.Setup(x => x.GetAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync(new ReasoningModelsResponse("synthetic", "high", ["high"], [new("model", "synthetic", true)]));
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true,
            ConfigureExtraServices = services => services.AddSingleton(models.Object) };
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Add("X-Test-Auth", "new-unassigned");
        await SeedForeignAsync(factory);
        var paths = new Dictionary<string, string> {
            ["settings"] = "/api/admin/upload-settings/", ["extraction"] = "/api/admin/extraction-instructions/",
            ["prompt-generation"] = "/api/admin/prompt-generation-instructions/",
            ["job-prompts"] = $"/api/jobs/{ForeignJob}/prompts/", ["reasoning-models"] = "/api/reasoning-models",
            ["access-management"] = "/api/access-management/users", ["simple-users"] = "/api/users/",
            ["organizations"] = "/api/organizations/", ["jobs"] = "/api/jobs/", ["applications"] = $"/api/jobs/{ForeignJob}/applications/",
            ["uploads"] = $"/api/upload-sessions/?jobId={ForeignJob}", ["analytics"] = "/api/stats/recruiters",
            ["stats"] = "/api/stats", ["audit"] = "/api/audit", ["dlq-operations"] = "/api/dlq/",
            ["bulk-scoring-operations"] = "/api/bulk-scoring-settings/"
        };
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (root is not null && !File.Exists(Path.Combine(root.FullName, "package.json"))) root = root.Parent;
        Assert.NotNull(root);
        using var inventory = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(root!.FullName,
            "tests", "fixtures", "authorization-parity-cases.json")));
        var inventoryIds = inventory.RootElement.GetProperty("administrationAmendment").GetProperty("capabilities")
            .EnumerateArray().Select(x => x.GetProperty("id").GetString()).OrderBy(x => x).ToArray();
        Assert.Equal(inventoryIds, paths.Keys.Concat(["llm-proxy", "shell-destinations", "navigation-audit", "source-connections"])
            .OrderBy(x => x).ToArray());
        foreach (var (id, path) in paths)
        {
            var response = await client.GetAsync(path);
            Assert.True(response.StatusCode == (id == "simple-users" ? HttpStatusCode.NotFound : HttpStatusCode.OK),
                $"{id}: {response.StatusCode}, {await response.Content.ReadAsStringAsync()}");
        }
        using var body = JsonDocument.Parse(await (await client.GetAsync("/api/jobs/")).Content.ReadAsStringAsync());
        Assert.Contains(body.RootElement.EnumerateArray(), row => row.GetProperty("id").GetString() == ForeignJob);
        // Stack B has no browser-facing LLM proxy; reasoning execution remains server-side.
        var routes = factory.Services.GetRequiredService<EndpointDataSource>().Endpoints.OfType<RouteEndpoint>()
            .Select(x => x.RoutePattern.RawText ?? "").ToArray();
        Assert.DoesNotContain(routes, x => x.StartsWith("/api/llm"));
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.False(await db.RoleAssignments.AnyAsync(x => x.UserObjectId == "99999999-9999-9999-9999-999999999999"));
    }
    [Theory]
    [InlineData("prompts")]
    [InlineData("applications")]
    public async Task Removed_member_cannot_access_foreign_job_resource(string resource)
    {
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true };
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Add("X-Test-Auth", "token-admin");
        await SeedForeignAsync(factory);
        factory.GroupMembers.Remove("22222222-2222-2222-2222-222222222222");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync($"/api/jobs/{ForeignJob}/{resource}/")).StatusCode);
    }
    [Fact]
    public async Task Unknown_member_is_automatic_then_effective_removal_discards_only_global_authority()
    {
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true };
        using var client = factory.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        client.DefaultRequestHeaders.Add("X-Test-Auth", "new-unassigned");
        var first = await client.GetAsync("/api/auth/me");
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        using var firstBody = JsonDocument.Parse(await first.Content.ReadAsStringAsync());
        var actor = firstBody.RootElement.GetProperty("objectId").GetString()!;
        Assert.Equal("admin", firstBody.RootElement.GetProperty("globalRole").GetString());
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/dlq/")).StatusCode);
        factory.GroupMembers.Remove(actor);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/dlq/")).StatusCode);
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.True(await db.Users.AnyAsync(x => x.EntraObjectId == actor && x.IsActive));
        Assert.True(await db.OrganizationMemberships.AnyAsync(x => x.UserId == actor && x.Status == "active"));
        Assert.False(await db.RoleAssignments.AnyAsync(x => x.UserObjectId == actor && x.Role == "admin"));
    }
    [Fact]
    public async Task Stale_Admin_claim_cannot_restore_removed_member_but_independent_recruiter_remains()
    {
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true };
        using var client = factory.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        client.DefaultRequestHeaders.Add("X-Test-Auth", "token-admin");
        using var first = JsonDocument.Parse(await (await client.GetAsync("/api/auth/me")).Content.ReadAsStringAsync());
        factory.GroupMembers.Remove(first.RootElement.GetProperty("objectId").GetString()!);
        var after = await client.GetAsync("/api/auth/me");
        Assert.Equal(HttpStatusCode.OK, after.StatusCode);
        using var afterBody = JsonDocument.Parse(await after.Content.ReadAsStringAsync());
        Assert.Equal(JsonValueKind.Null, afterBody.RootElement.GetProperty("globalRole").ValueKind);
        Assert.Contains(afterBody.RootElement.GetProperty("authorizations").EnumerateArray(), row => row.GetProperty("role").GetString() == "recruiter");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/dlq/")).StatusCode);
    }
    [Fact]
    public async Task Group_member_without_a_personal_Admin_row_uses_global_operational_capability()
    {
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true };
        using var client = factory.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        client.DefaultRequestHeaders.Add("X-Test-Auth", "assigned");
        var me = await client.GetAsync("/api/auth/me");
        Assert.Equal(HttpStatusCode.OK, me.StatusCode);
        using var body = JsonDocument.Parse(await me.Content.ReadAsStringAsync());
        Assert.Equal("system_group", body.RootElement.GetProperty("adminEntitlement").GetProperty("source").GetString());
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/dlq/")).StatusCode);
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        Assert.False(await db.RoleAssignments.AnyAsync(x => x.Role == "admin" && x.UserObjectId == body.RootElement.GetProperty("objectId").GetString()));
    }
    [Fact]
    public async Task Ordinary_scoped_user_cannot_read_or_bulk_delete_global_DLQ()
    {
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory();
        using var client = factory.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        client.DefaultRequestHeaders.Add("X-Test-Auth", "assigned");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/dlq/")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/dlq/bulk-delete", new { ids = Array.Empty<string>() })).StatusCode);
    }
}
