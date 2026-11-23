using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Moq;
using TalentMatch.Application.BulkScoringRequests;
using TalentMatch.Application.BulkScoringRequests.SourceConnections;
using TalentMatch.Infrastructure.Persistence;

namespace TalentMatch.Web.Tests;

public sealed class AdministrationBoundaryTests
{
    [Fact]
    public async Task Verified_global_Admin_still_requires_separate_delegated_source_authorization_without_fallback()
    {
        var source = new Mock<ISourceConnectionWorkflow>(MockBehavior.Strict);
        source.Setup(x => x.CountUnexpiredPendingAsync(It.IsAny<string>(), It.IsAny<DateTime>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(0);
        source.Setup(x => x.BeginAsync(It.IsAny<SourceConnectionStart>(), It.IsAny<CancellationToken>()))
            .ThrowsAsync(new BulkApiException(403, "source_authorization_required", "Connect a source identity separately."));
        var address = new Mock<IBulkSourceClientAddress>();
        address.Setup(x => x.GetAddress()).Returns(IPAddress.Parse("203.0.113.10"));
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true,
            ConfigureExtraServices = services => {
                services.AddSingleton(source.Object); services.AddSingleton(address.Object);
                services.AddSingleton(new BulkScoringOptions { Mode = SharePointMode.Mock });
                services.AddSingleton(new byte[32]); // Synthetic admission key, never a source credential.
            } };
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Add("X-Test-Auth", "new-unassigned");
        await GroupAdminCapabilityTests.SeedForeignAsync(factory);
        using var me = await client.GetAsync("/api/auth/me");
        Assert.Equal(HttpStatusCode.OK, me.StatusCode);
        using var context = JsonDocument.Parse(await me.Content.ReadAsStringAsync());
        Assert.Equal("admin", context.RootElement.GetProperty("globalRole").GetString());
        var response = await client.PostAsJsonAsync($"/api/jobs/{GroupAdminCapabilityTests.ForeignJob}/source-connections",
            new { folderUrl = "https://contoso.sharepoint.com/sites/hr/Shared%20Documents/Candidates" });
        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        Assert.Contains("source_authorization_required", await response.Content.ReadAsStringAsync());
        source.Verify(x => x.BeginAsync(It.Is<SourceConnectionStart>(start =>
            start.ProductActorId == "99999999-9999-9999-9999-999999999999"), It.IsAny<CancellationToken>()), Times.Once);
        source.Verify(x => x.CountUnexpiredPendingAsync(It.IsAny<string>(), It.IsAny<DateTime>(), It.IsAny<CancellationToken>()), Times.Once);
        source.VerifyNoOtherCalls();
        var payload = context.RootElement.ToString();
        foreach (var forbidden in new[] { "directMemberObjectIds", "eligibleUserObjectIds", "secret", "accessToken",
            "Files.Read.All", "Sites.Read.All", "azureRoles", "sqlOwner" }) Assert.DoesNotContain(forbidden, payload);
    }

    [Fact]
    public async Task Denied_resolution_audit_is_correlated_to_current_principal_target_and_generation_not_a_roster()
    {
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true };
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Add("X-Test-Auth", "new-unassigned");
        factory.GroupMembers.Remove("99999999-9999-9999-9999-999999999999");
        var response = await client.GetAsync("/api/dlq/");
        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var audit = await db.ProcessingEvents.OrderByDescending(x => x.Timestamp).FirstAsync();
        Assert.Equal(response.Headers.GetValues("X-Correlation-ID").Single(), audit.CorrelationId);
        using var details = JsonDocument.Parse(audit.PayloadJson);
        Assert.Equal("cccccccc-cccc-4ccc-8ccc-cccccccccccc", details.RootElement.GetProperty("principalObjectId").GetString());
        Assert.Equal("synthetic-sql", details.RootElement.GetProperty("targetKey").GetString());
        Assert.Equal(2, details.RootElement.GetProperty("authorityVersion").GetInt32());
        Assert.DoesNotContain("directMember", audit.PayloadJson);
    }
}
