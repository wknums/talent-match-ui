using System.Net;
using System.Text;
using System.Text.Json;
using Azure.Core;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using TalentMatch.Application.Common.Interfaces;
using TalentMatch.Domain.Interfaces;
using TalentMatch.Infrastructure.Persistence;
using TalentMatch.Infrastructure.Services;

namespace TalentMatch.Web.Tests;

public sealed class GroupAdminRevocationTests
{
    internal const string Tenant = "11111111-1111-1111-1111-111111111111";
    internal const string Actor = "22222222-2222-2222-2222-222222222222";
    private const string Peer = "77777777-7777-7777-7777-777777777777";
    internal sealed class Clock : TimeProvider
    {
        public DateTimeOffset Now = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => Now;
    }
    private sealed class Credential : TokenCredential
    {
        public override AccessToken GetToken(TokenRequestContext context, CancellationToken ct) => new("synthetic-not-reusable", DateTimeOffset.MaxValue);
        public override ValueTask<AccessToken> GetTokenAsync(TokenRequestContext context, CancellationToken ct) => ValueTask.FromResult(GetToken(context, ct));
    }
    private sealed class DirectoryHandler : HttpMessageHandler
    {
        public bool Member = true, Enabled = true;
        public int Status = 200, Reads;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Reads++;
            var uri = request.RequestUri!;
            var path = uri.AbsolutePath;
            var roster = new[] { Peer }.Concat(Member ? [Actor] : []).Select(id => new Dictionary<string, string>
                { ["id"] = id, ["@odata.type"] = "#microsoft.graph.user" }).ToArray();
            object body = path.EndsWith("/groups/cccccccc-cccc-4ccc-8ccc-cccccccccccc")
                ? new { id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc", securityEnabled = true, groupTypes = Array.Empty<string>() }
                : path.Contains("/users/") ? new { id = uri.Segments.Last(), accountEnabled = uri.Segments.Last() != Actor || Enabled, userType = "Member" }
                : uri.Query.Contains("page=2") ? new { value = roster.Skip(1).ToArray() }
                : new Dictionary<string, object> { ["value"] = roster.Take(1).ToArray(),
                    ["@odata.nextLink"] = $"https://graph.microsoft.com{path}?page=2" };
            return Task.FromResult(new HttpResponseMessage((HttpStatusCode)Status)
                { Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json") });
        }
    }
    [Theory]
    [InlineData("removal")]
    [InlineData("directory-disabled")]
    [InlineData("unavailable")]
    [InlineData("throttled")]
    public async Task Active_session_denies_within_270_seconds_without_sliding_or_stale_Admin_claim(string change)
    {
        var clock = new Clock();
        var directory = new DirectoryHandler();
        using var http = new HttpClient(directory);
        var provider = new GraphAdministrationEvidenceProvider(http, new Credential(), clock, Tenant,
            "55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666");
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory
            { GroupMode = true, DirectoryProvider = provider, Clock = clock };
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Add("X-Test-Auth", "token-admin");
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/dlq/")).StatusCode);
        var effectiveAt = clock.Now;
        using var first = JsonDocument.Parse(await (await client.GetAsync("/api/auth/me")).Content.ReadAsStringAsync());
        var deadline = first.RootElement.GetProperty("refreshRequiredAt").GetDateTimeOffset();
        if (change == "removal") directory.Member = false;
        if (change == "directory-disabled") directory.Enabled = false;
        if (change == "unavailable") directory.Status = 503;
        if (change == "throttled") directory.Status = 429;
        clock.Now = deadline.AddMilliseconds(-1);
        using var cached = JsonDocument.Parse(await (await client.GetAsync("/api/auth/me")).Content.ReadAsStringAsync());
        Assert.Equal(deadline, cached.RootElement.GetProperty("refreshRequiredAt").GetDateTimeOffset());
        clock.Now = deadline;
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/dlq/")).StatusCode);
        Assert.InRange((clock.Now - effectiveAt).TotalSeconds, 0, 270);
        Assert.True(clock.Now - effectiveAt < TimeSpan.FromMinutes(15));
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/dlq/")).StatusCode);
        if (change == "removal")
        {
            using var remaining = JsonDocument.Parse(await (await client.GetAsync("/api/auth/me")).Content.ReadAsStringAsync());
            Assert.Equal(JsonValueKind.Null, remaining.RootElement.GetProperty("globalRole").ValueKind);
            var scope = Assert.Single(remaining.RootElement.GetProperty("authorizations").EnumerateArray());
            Assert.Equal("recruiter", scope.GetProperty("role").GetString());
            Assert.Equal("33333333-3333-3333-3333-333333333333", scope.GetProperty("organizationId").GetString());
            Assert.Equal("44444444-4444-4444-4444-444444444444", scope.GetProperty("departmentId").GetString());
        }
    }
    [Theory]
    [InlineData("local-disabled")]
    [InlineData("generation")]
    [InlineData("restart")]
    public async Task Local_disablement_generation_and_restart_recheck_next_protected_operation(string change)
    {
        var clock = new Clock();
        var directory = new DirectoryHandler();
        using var http = new HttpClient(directory);
        var provider = new GraphAdministrationEvidenceProvider(http, new Credential(), clock, Tenant,
            "55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666");
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory { GroupMode = true, DirectoryProvider = provider, Clock = clock };
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Add("X-Test-Auth", "token-admin");
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/dlq/")).StatusCode);
        directory.Member = false;
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            if (change == "local-disabled") (await db.Users.SingleAsync(x => x.EntraObjectId == Actor)).IsActive = false;
            if (change == "generation") (await db.SystemAdministrationConfigurations.SingleAsync()).AuthorityVersion++;
            await db.SaveChangesAsync();
        }
        if (change == "restart")
        {
            // A newly constructed runtime cannot recover the prior process's cached proof.
            var restarted = new GraphAdministrationEvidenceProvider(http, new Credential(), clock, Tenant,
                "55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666");
            var proof = await restarted.GetGroupEvidenceAsync(new(Tenant, "cccccccc-cccc-4ccc-8ccc-cccccccccccc", 2, Actor));
            Assert.DoesNotContain(Actor, proof.DirectMemberObjectIds);
            clock.Now += TimeSpan.FromSeconds(270);
        }
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("/api/dlq/")).StatusCode);
    }
}
