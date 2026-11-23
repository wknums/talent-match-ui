using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Diagnostics;
using FluentAssertions;
using Microsoft.AspNetCore.Mvc.Testing;
using TalentMatch.Domain.Interfaces;
using TalentMatch.Domain.Entities;
using TalentMatch.Application.Common.Interfaces;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using TalentMatch.Infrastructure.Persistence;

namespace TalentMatch.Web.Tests;

public sealed class AuthorizationParityTests
{
    [Fact]
    public async Task BothPersistedHttpHosts_CompareAllRetainedLegacyCases()
    {
        var root = FindRepositoryRoot();
        using var fixture = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(root, "tests/fixtures/authorization-parity-cases.json")));
        var start = new ProcessStartInfo("node") { WorkingDirectory = root, RedirectStandardOutput = true,
            RedirectStandardError = true, UseShellExecute = false, CreateNoWindow = true };
        start.Environment["STORAGE_PROVIDER"] = "local";
        foreach (var argument in new[] { "node_modules/tsx/dist/cli.mjs", "tests/integration/run-auth-parity.ts", "--legacy-json" })
            start.ArgumentList.Add(argument);
        using var process = Process.Start(start)!;
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(3));
        try { await process.WaitForExitAsync(timeout.Token); }
        finally { if (!process.HasExited) process.Kill(entireProcessTree: true); }
        process.ExitCode.Should().Be(0, await stderr);
        var lines = (await stdout).Split('\n').Where(line => line.StartsWith("PARITY_JSON:", StringComparison.Ordinal)).ToArray();
        lines.Should().ContainSingle();
        var stackA = JsonNode.Parse(lines.Single()["PARITY_JSON:".Length..])!.AsArray();
        var cases = fixture.RootElement.GetProperty("cases").EnumerateArray().ToArray();
        stackA.Count.Should().Be(cases.Length);
        stackA.Select(item => item!["id"]!.GetValue<string>()).Distinct().Should().HaveCount(cases.Length);
        foreach (var testCase in cases)
        {
            var actualA = stackA.Single(item => item!["id"]!.GetValue<string>() == testCase.GetProperty("id").GetString())!;
            var actualB = await ExecutePersistedLegacyAsync(fixture.RootElement.GetProperty("referenceState"), testCase);
            JsonNode.DeepEquals(actualA, actualB).Should().BeTrue("legacy case {0} compares actual hosts.\nA: {1}\nB: {2}",
                testCase.GetProperty("id").GetString(), actualA.ToJsonString(), actualB.ToJsonString());
            actualB["status"]!.GetValue<int>().Should().Be(testCase.GetProperty("expectedByMode").GetProperty("entra").GetProperty("status").GetInt32());
            actualB["correlation"]!.GetValue<bool>().Should().BeTrue();
        }
    }

    private static async Task<JsonNode> ExecutePersistedLegacyAsync(JsonElement reference, JsonElement testCase)
    {
        const string administrator = "12121212-1212-4121-8121-121212121212";
        var tenant = reference.GetProperty("configuredTenantId").GetString()!;
        var org = reference.GetProperty("primaryOrganizationId").GetString()!;
        var otherOrg = reference.GetProperty("otherOrganizationId").GetString()!;
        var dept = reference.GetProperty("primaryDepartmentId").GetString()!;
        var replacement = reference.GetProperty("replacementDepartmentId").GetString()!;
        var otherDept = reference.GetProperty("otherDepartmentId").GetString()!;
        var profiles = reference.GetProperty("profiles");
        var input = testCase.GetProperty("input");
        var id = testCase.GetProperty("id").GetString()!;
        var scenario = testCase.TryGetProperty("authScenario", out var scenarioValue) ? scenarioValue.GetString()! : "admin";
        var host = testCase.GetProperty("host").GetString()!;
        var auth = host == "auth";
        var organization = host == "organization";
        var request = testCase.GetProperty("request");
        var path = request.GetProperty("path").GetString()!;
        var targetMatch = System.Text.RegularExpressions.Regex.Match(path, @"/users/([0-9a-f-]{36})");
        var targetId = targetMatch.Success ? targetMatch.Groups[1].Value
            : request.TryGetProperty("body", out var requestBody) && requestBody.TryGetProperty("userObjectId", out var targetValue)
                ? targetValue.GetString()! : profiles.GetProperty("pendingUser").GetProperty("objectId").GetString()!;
        var profileKey = auth ? scenario switch {
            "disabled" => "disabledUser", "new-unassigned" or "unassigned" => "pendingUser", _ => "assignedRecruiter" }
            : organization ? "pendingUser"
            : input.TryGetProperty("profile", out var key) ? key.GetString()!
            : input.TryGetProperty("resultingProfile", out key) ? key.GetString()! : "pendingUser";
        var selected = profiles.GetProperty(profileKey);
        var actorId = auth ? selected.GetProperty("objectId").GetString()! : administrator;
        if (auth) targetId = actorId;
        using var factory = new OrganizationEndpointsTests.OrganizationFactory();
        using var client = factory.CreateClient(ClientOptions());
        await factory.ResetAsync();
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            await db.Database.EnsureDeletedAsync();
            await db.Database.EnsureCreatedAsync();
            db.Organizations.AddRange(new Organization { Id = org, Name = "Primary", UpdatedBy = "test" },
                new Organization { Id = otherOrg, Name = "Other", UpdatedBy = "test" });
            db.Departments.AddRange(new Department { Id = dept, OrganizationId = org, Name = "Engineering", UpdatedBy = "test" },
                new Department { Id = replacement, OrganizationId = org, Name = "Operations", UpdatedBy = "test" },
                new Department { Id = otherDept, OrganizationId = otherOrg, Name = "Finance", UpdatedBy = "test" });
            await db.SaveChangesAsync();
            if (!(auth && scenario == "new-unassigned"))
                await InsertLegacyProfileAsync(db, selected, targetId, tenant, id, input);
            if (!auth)
            {
                db.Users.Add(new User { Id = actorId, Username = actorId, FullName = "Synthetic", AuthenticationProvider = "entra",
                    EntraTenantId = tenant, EntraObjectId = actorId, PasswordHash = null, IsActive = true });
                db.DepartmentMemberships.Add(new DepartmentMembership { Id = "actor-dm", UserId = actorId, OrganizationId = org,
                    DepartmentId = dept, UpdatedBy = "test" });
                await db.SaveChangesAsync();
                db.OrganizationMemberships.Add(new OrganizationMembership { Id = "actor-om", UserId = actorId, OrganizationId = org,
                    DefaultDepartmentMembershipId = "actor-dm", UpdatedBy = "test" });
                db.RoleAssignments.Add(new RoleAssignment { Id = "actor-role", UserId = actorId, TenantId = tenant, UserObjectId = actorId,
                    Role = scenario == "organization-admin" ? "organization_admin" : "admin",
                    Source = scenario == "organization-admin" ? "delegated" : "bootstrap",
                    OrganizationId = scenario == "organization-admin" ? org : null, UpdatedBy = "test" });
            }
            if (id == "revocation-organization-role-targeted-only")
                db.RoleAssignments.AddRange(
                    new RoleAssignment { Id = input.GetProperty("revokedAssignmentId").GetString()!, UserId = targetId,
                        TenantId = tenant, UserObjectId = targetId, Role = "recruiter", OrganizationId = org, DepartmentId = dept,
                        Source = "delegated", UpdatedBy = "test" },
                    new RoleAssignment { Id = input.GetProperty("preservedAssignmentId").GetString()!, UserId = targetId,
                        TenantId = tenant, UserObjectId = targetId, Role = "business_panel", OrganizationId = otherOrg,
                        DepartmentId = otherDept, Source = "delegated", UpdatedBy = "test" });
            db.SystemAdministrationConfigurations.Add(new SystemAdministrationConfiguration { Id = "config",
                EnvironmentKey = "synthetic-test", SqlTargetKey = "synthetic-sql", TenantId = tenant, Mode = "individual",
                LegacyIndividualObjectId = administrator, InitialOrganizationId = org, InitialDepartmentId = dept,
                AuthorityVersion = 1, CommittedAt = DateTime.UtcNow, CommittedBy = "test" });
            await db.SaveChangesAsync();
        }
        client.DefaultRequestHeaders.Add("X-Test-Auth", auth ? scenario : scenario == "organization-admin" ? scenario : "admin");
        client.DefaultRequestHeaders.Add("X-Test-ObjectId", actorId);
        var before = await LegacySnapshotAsync(factory);
        using var response = await SendAsync(client, request);
        var text = await response.Content.ReadAsStringAsync();
        var body = string.IsNullOrEmpty(text) ? new JsonObject() : JsonNode.Parse(text)!.AsObject();
        using var finalScope = factory.Services.CreateScope();
        var finalDb = finalScope.ServiceProvider.GetRequiredService<AppDbContext>();
        var user = await finalDb.Users.AsNoTracking().SingleOrDefaultAsync(row => row.Id == targetId);
        var assignments = await finalDb.RoleAssignments.AsNoTracking().ToListAsync();
        var events = await finalDb.ProcessingEvents.AsNoTracking().ToListAsync();
        var failed = events.Count(item => item.PayloadJson.Contains("\"result\":\"failed\"", StringComparison.Ordinal));
        var defaultId = body["memberships"]?.AsArray().FirstOrDefault()?["defaultDepartmentId"]
            ?? body["defaultDepartmentId"] ?? body["organizations"]?.AsArray().FirstOrDefault(item =>
                item!["organizationId"]!.GetValue<string>() == org)?["defaultDepartmentId"];
        return JsonSerializer.SerializeToNode(new {
            id, status = (int)response.StatusCode, error = body["error"]?.GetValue<string>(),
            publicIdentity = body["userId"] is null ? null : new[] {
                body["userId"]!.GetValue<string>(), body["tenantId"]!.GetValue<string>(), body["objectId"]!.GetValue<string>() },
            profileIdentity = user is null ? null : new[] { user.Id, user.EntraTenantId, user.EntraObjectId },
            authorizationVersion = user?.AuthorizationVersion, defaultDepartmentId = defaultId?.GetValue<string>(),
            stateChanged = before != await LegacySnapshotAsync(factory), profileActive = user?.IsActive,
            targetRevoked = input.TryGetProperty("revokedAssignmentId", out var revoked)
                ? assignments.FirstOrDefault(item => item.Id == revoked.GetString())?.Status == "revoked" : (bool?)null,
            unrelatedScopesPreserved = input.TryGetProperty("preservedAssignmentId", out var preserved)
                ? assignments.FirstOrDefault(item => item.Id == preserved.GetString())?.Status == "active" : (bool?)null,
            successAudits = auth ? 0 : events.Count - failed, failureAudits = organization ? failed : 0,
            correlation = body["correlationId"] is null || body["correlationId"]!.GetValue<string>()
                == response.Headers.GetValues("X-Correlation-ID").Single(),
        })!;
    }

    private static async Task InsertLegacyProfileAsync(AppDbContext db, JsonElement profile, string objectId,
        string tenant, string caseId, JsonElement input)
    {
        db.Users.Add(new User { Id = objectId, Username = objectId, FullName = "Synthetic", AuthenticationProvider = "entra",
            EntraTenantId = tenant, EntraObjectId = objectId, PasswordHash = null, IsActive = profile.GetProperty("isActive").GetBoolean(),
            AuthorizationVersion = profile.GetProperty("authorizationVersion").GetInt32() });
        await db.SaveChangesAsync();
        foreach (var membership in profile.GetProperty("memberships").EnumerateArray())
        {
            var organizationId = membership.GetProperty("organizationId").GetString()!;
            foreach (var departmentId in membership.GetProperty("departmentIds").EnumerateArray().Select(value => value.GetString()!))
                db.DepartmentMemberships.Add(new DepartmentMembership { Id = $"{objectId}/{departmentId}", UserId = objectId,
                    OrganizationId = organizationId, DepartmentId = departmentId, UpdatedBy = "test" });
            await db.SaveChangesAsync();
            db.OrganizationMemberships.Add(new OrganizationMembership { Id = $"{objectId}/{organizationId}", UserId = objectId,
                OrganizationId = organizationId, DefaultDepartmentMembershipId = $"{objectId}/{membership.GetProperty("defaultDepartmentId").GetString()}",
                UpdatedBy = "test" });
        }
        foreach (var assignment in profile.GetProperty("assignments").EnumerateArray())
        {
            var organizationId = assignment.GetProperty("organizationId").GetString();
            var role = assignment.GetProperty("role").GetString()!;
            var assignmentId = caseId == "revocation-access-role-preserves-unrelated-scope" && role == "recruiter"
                ? input.GetProperty("revokedAssignmentId").GetString()! : assignment.GetProperty("assignmentId").GetString()!;
            var status = assignment.GetProperty("status").GetString()!;
            db.RoleAssignments.Add(new RoleAssignment { Id = assignmentId, UserId = objectId, TenantId = tenant, UserObjectId = objectId,
                Role = role, OrganizationId = organizationId, DepartmentId = assignment.GetProperty("departmentId").GetString(),
                Source = assignment.GetProperty("source").GetString()!, Status = status, RevokedAt = status == "revoked" ? ParityNow : null,
                UpdatedBy = "test" });
        }
        await db.SaveChangesAsync();
    }

    private static async Task<string> LegacySnapshotAsync(OrganizationEndpointsTests.OrganizationFactory factory)
    {
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        return JsonSerializer.Serialize(new {
            users = await db.Users.AsNoTracking().OrderBy(row => row.Id).Select(row => new { row.Id, row.IsActive, row.AuthorizationVersion }).ToListAsync(),
            departments = await db.Departments.AsNoTracking().OrderBy(row => row.Id).Select(row => new { row.Id, row.Name, row.Status }).ToListAsync(),
            memberships = await db.OrganizationMemberships.AsNoTracking().OrderBy(row => row.Id)
                .Select(row => new { row.Id, row.Status, row.DefaultDepartmentMembershipId }).ToListAsync(),
            departmentsMemberships = await db.DepartmentMemberships.AsNoTracking().OrderBy(row => row.Id).Select(row => new { row.Id, row.Status }).ToListAsync(),
            assignments = await db.RoleAssignments.AsNoTracking().OrderBy(row => row.Id).Select(row => new { row.Id, row.Status }).ToListAsync(),
        });
    }
    private static readonly DateTime ParityNow = new(2026, 11, 7, 0, 0, 0, DateTimeKind.Utc);
    private const string ParityActor = "22222222-2222-2222-2222-222222222222";
    private const string ParityUnknown = "99999999-9999-9999-9999-999999999999";
    private const string ParityDepartment = "44444444-4444-4444-4444-444444444444";
    private const string ReplacementGroup = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

    [Fact]
    public async Task BothPersistedHttpHosts_CompareEveryAdministrationCaseAndPublicField()
    {
        var root = FindRepositoryRoot();
        using var fixture = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(root,
            "tests/fixtures/authorization-parity-cases.json")));
        var amendment = fixture.RootElement.GetProperty("administrationAmendment");
        amendment.GetProperty("capabilityInventoryVersion").GetString().Should().Be("admin-capabilities-v1");
        var cases = amendment.GetProperty("cases").EnumerateArray().ToArray();
        cases.Select(item => item.GetProperty("id").GetString()).Distinct().Should().HaveCount(cases.Length);
        var start = new ProcessStartInfo("node") {
            WorkingDirectory = root, RedirectStandardOutput = true, RedirectStandardError = true,
            UseShellExecute = false, CreateNoWindow = true,
        };
        start.Environment["STORAGE_PROVIDER"] = "local";
        start.ArgumentList.Add("node_modules/tsx/dist/cli.mjs");
        start.ArgumentList.Add("tests/integration/run-auth-parity.ts");
        start.ArgumentList.Add("--amendment-json");
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Node parity host did not start.");
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(3));
        try { await process.WaitForExitAsync(timeout.Token); }
        finally { if (!process.HasExited) process.Kill(entireProcessTree: true); }
        process.ExitCode.Should().Be(0, await stderr);
        var lines = (await stdout).Split('\n').Where(line => line.StartsWith("PARITY_JSON:", StringComparison.Ordinal)).ToArray();
        lines.Should().ContainSingle("the actual Stack A host must emit exactly one complete observation set");
        var stackA = JsonNode.Parse(lines.Single()["PARITY_JSON:".Length..])!.AsArray();
        stackA.Count.Should().Be(cases.Length);
        stackA.Select(item => item!["id"]!.GetValue<string>()).Distinct().Should().HaveCount(cases.Length);
        foreach (var testCase in cases)
        {
            var id = testCase.GetProperty("id").GetString()!;
            var actualA = stackA.Single(item => item!["id"]!.GetValue<string>() == id)!;
            var actualB = await ExecuteAdministrationCaseAsync(testCase);
            JsonNode.DeepEquals(actualA, actualB).Should().BeTrue(
                "case {0} must compare actual HTTP/persisted fields, not mirrored expected outputs.\nA: {1}\nB: {2}",
                id, actualA.ToJsonString(), actualB.ToJsonString());
            AssertAdministrationOutcome(testCase, actualB);
        }
    }

    private static void AssertAdministrationOutcome(JsonElement testCase, JsonNode result)
    {
        var expected = testCase.GetProperty("expected").GetString();
        var status = result["status"]!.GetValue<int>();
        if (expected is "automaticContextAndGlobalAdmin" or "preserveDefaultsAndScopedGrants" or "legacyIndividualAdmin")
        {
            status.Should().Be(200);
            result["globalRole"]!.GetValue<string>().Should().Be("admin");
            result["entitlementSeconds"]!.GetValue<double>().Should().BeInRange(1, 299);
        }
        else if (expected == "independentScopedOnly")
        {
            status.Should().Be(200);
            result["globalRole"].Should().BeNull();
        }
        else if (expected == "receiptOnlyNoProductionAuthority")
        {
            status.Should().Be(201);
            result["receiptCount"]!.GetValue<int>().Should().Be(1);
            result["productionAuthorityGranted"]!.GetValue<bool>().Should().BeFalse();
            result["productionGlobalRole"].Should().BeNull();
            result["committedVersion"]!.GetValue<int>().Should().Be(2);
            result["receipt"]!["stackMatchesRuntime"]!.GetValue<bool>().Should().BeTrue();
            result["receipt"]!["publicFieldsMatch"]!.GetValue<bool>().Should().BeTrue();
        }
        else
        {
            status.Should().BeGreaterThanOrEqualTo(400);
            result["receiptCount"]!.GetValue<int>().Should().Be(0);
            if (expected is not ("rejectAndReevaluate" or "denyNoFallback"))
                result["error"]!.GetValue<string>().Should().Be(expected);
        }
        result["sqlProof"]!.GetValue<bool>().Should().BeFalse("application proof never certifies SQL bootstrap");
        result["correlation"]!.GetValue<bool>().Should().BeTrue();
    }

    private static async Task<JsonNode> ExecuteAdministrationCaseAsync(JsonElement testCase)
    {
        var id = testCase.GetProperty("id").GetString()!;
        var configuration = testCase.GetProperty("configuration").GetString()!;
        var profile = testCase.GetProperty("profile").GetString()!;
        var candidate = configuration.StartsWith("pending", StringComparison.Ordinal);
        var rollback = configuration == "pendingIndividualRollback";
        var actor = profile == "disabled" ? "88888888-8888-8888-8888-888888888888"
            : profile is "unknown" or "pending" ? ParityUnknown : ParityActor;
        var clock = new GroupAdminRevocationTests.Clock { Now = new DateTimeOffset(ParityNow) };
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory {
            GroupMode = configuration != "committedIndividual", Clock = clock,
            DirectoryProvider = new ParityDirectory(testCase),
        };
        using var client = factory.CreateClient(ClientOptions());
        client.DefaultRequestHeaders.Add("X-Test-Auth",
            profile == "disabled" ? "disabled" : actor == ParityUnknown ? "new-unassigned" : "token-admin");
        if (testCase.TryGetProperty("token", out _))
            client.DefaultRequestHeaders.Add("X-Test-Overage", "true");
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            if (profile == "pending")
                db.Users.Add(new User { Id = actor, Username = "synthetic", FullName = "Synthetic",
                    AuthenticationProvider = "entra", EntraTenantId = GroupAdminRevocationTests.Tenant,
                    EntraObjectId = actor, PasswordHash = null, IsActive = true });
            if (profile is "organization_admin" or "business_panel" or "revoked")
            {
                var assignment = await db.RoleAssignments.SingleAsync(row => row.UserId == actor);
                if (profile == "revoked") { assignment.Status = "revoked"; assignment.RevokedAt = ParityNow; }
                else {
                    assignment.Role = profile;
                    if (profile == "organization_admin") assignment.DepartmentId = null;
                }
            }
            if (profile == "invalidDefault") {
                var membership = await db.DepartmentMemberships.SingleAsync(row => row.UserId == actor);
                membership.Status = "revoked"; membership.RevokedAt = ParityNow;
            }
            if (testCase.TryGetProperty("generation", out var generation))
                (await db.SystemAdministrationConfigurations.SingleAsync()).AuthorityVersion = generation.GetInt32();
            await db.SaveChangesAsync();
        }
        if (candidate) {
            await AdminTransitionEndpointsTests.StageAsync(factory);
            using var scope = factory.Services.CreateScope();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var transition = await db.AdministrationTransitions.SingleAsync();
            var descriptor = JsonSerializer.Deserialize<SystemAdministrationConfiguration>(transition.CandidateConfiguration)!;
            descriptor.Mode = rollback ? "individual" : "group";
            descriptor.GroupObjectId = rollback ? null : ReplacementGroup;
            descriptor.LegacyIndividualObjectId = rollback ? actor : null;
            if (!rollback) {
                var mapping = new RoleGroupMapping { TenantId = GroupAdminRevocationTests.Tenant, GroupObjectId = ReplacementGroup,
                    Role = "admin", Purpose = "system_admin", UpdatedBy = "test" };
                db.RoleGroupMappings.Add(mapping);
                descriptor.SystemRoleGroupMappingId = mapping.Id;
            } else descriptor.SystemRoleGroupMappingId = null;
            var json = JsonSerializer.SerializeToNode(descriptor)!.AsObject();
            json["verificationRuntimes"] = JsonSerializer.SerializeToNode(new Dictionary<string, string> {
                ["stack-a"] = "administration-candidate-v1", ["stack-b"] = "administration-candidate-v1" });
            json["capabilityInventoryVersion"] = "admin-capabilities-v1";
            transition.CandidateConfiguration = json.ToJsonString();
            transition.LeaseExpiresAt = ParityNow.AddMinutes(3);
            if (testCase.TryGetProperty("phase", out var phase)) transition.Phase = phase.GetString()!;
            if (rollback)
                db.RoleAssignments.Add(new RoleAssignment { UserId = actor, TenantId = GroupAdminRevocationTests.Tenant,
                    UserObjectId = actor, Role = "admin", Source = "bootstrap", ManagedTransitionId = transition.Id,
                    ManagementSource = "deployment", UpdatedBy = "test" });
            await db.SaveChangesAsync();
        }
        if (configuration == "committedIndividual" || profile == "scopedWithLegacyAdmin")
        {
            using var scope = factory.Services.CreateScope();
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.RoleAssignments.Add(new RoleAssignment { UserId = actor, TenantId = GroupAdminRevocationTests.Tenant,
                UserObjectId = actor, Role = "admin", Source = "bootstrap", UpdatedBy = "test" });
            await db.SaveChangesAsync();
        }
        using var response = candidate
            ? await client.PostAsync("/api/auth/admin-transition/verify",
                new StringContent("""{"transitionId":"77777777-7777-4777-8777-777777777777","candidateVersion":3}""", Encoding.UTF8, "application/json"))
            : await client.GetAsync("/api/auth/me");
        var body = JsonNode.Parse(await response.Content.ReadAsStringAsync())!.AsObject();
        using var production = candidate ? await client.GetAsync("/api/auth/me") : null;
        var productionBody = production is null ? body : JsonNode.Parse(await production.Content.ReadAsStringAsync())!.AsObject();
        using var finalScope = factory.Services.CreateScope();
        var finalDb = finalScope.ServiceProvider.GetRequiredService<AppDbContext>();
        var user = await finalDb.Users.AsNoTracking().SingleOrDefaultAsync(row => row.EntraObjectId == actor);
        var scopes = (body["authorizations"]?.AsArray() ?? []).Select(item => new object?[] {
            item!["role"]?.GetValue<string>(), item["organizationId"]?.GetValue<string>(),
            item["departmentId"]?.GetValue<string>(), item["assignmentSource"]?.GetValue<string>() })
            .OrderBy(item => string.Join(",", item), StringComparer.Ordinal).ToArray();
        var receipt = await finalDb.VerificationReceipts.AsNoTracking().SingleOrDefaultAsync();
        var result = new {
            id, status = (int)response.StatusCode, error = body["error"]?.GetValue<string>(),
            publicIdentity = body["userId"] is null ? null : new[] {
                body["userId"]!.GetValue<string>(), body["tenantId"]!.GetValue<string>(), body["objectId"]!.GetValue<string>() },
            profileIdentity = user is null ? null : new[] { user.Id, user.EntraTenantId, user.EntraObjectId },
            globalRole = body["globalRole"]?.GetValue<string>(), administrationMode = body["administrationMode"]?.GetValue<string>(),
            authorityVersion = body["authorityVersion"]?.GetValue<int>(), authorizationVersion = user?.AuthorizationVersion,
            defaultDepartmentId = body["memberships"]?.AsArray().FirstOrDefault()?["defaultDepartmentId"]?.GetValue<string>(),
            scopes, source = body["adminEntitlement"]?["source"]?.GetValue<string>(),
            entitlementSeconds = body["adminEntitlement"] is null ? (double?)null
                : (DateTime.Parse(body["adminEntitlement"]!["validUntil"]!.GetValue<string>()).ToUniversalTime() - ParityNow).TotalSeconds,
            profileActive = user?.IsActive, personalAdminCount = await finalDb.RoleAssignments.CountAsync(row => row.Role == "admin"),
            committedVersion = (await finalDb.SystemAdministrationConfigurations.SingleAsync()).AuthorityVersion,
            receiptCount = receipt is null ? 0 : 1, receiptMode = receipt?.Mode, sqlProof = receipt?.SqlBootstrapPassed ?? false,
            receipt = receipt is null ? null : new {
                candidateVersion = receipt.CandidateVersion, memberObjectId = receipt.MemberObjectId,
                principalObjectId = receipt.PrincipalObjectId, runtimeVersion = receipt.RuntimeVersion,
                capabilityInventoryVersion = receipt.CapabilityInventoryVersion,
                expiresInSeconds = (receipt.ExpiresAt - ParityNow).TotalSeconds,
                stackMatchesRuntime = receipt.Stack == "stack-b" && body["stack"]?.GetValue<string>() == "stack-b",
                publicFieldsMatch = receipt.CandidateVersion == body["candidateVersion"]?.GetValue<int>()
                    && receipt.MemberObjectId == body["memberObjectId"]?.GetValue<string>()
                    && receipt.CorrelationId == body["correlationId"]?.GetValue<string>(),
            },
            productionAuthorityGranted = body["productionAuthorityGranted"]?.GetValue<bool>(),
            productionStatus = (int)(production?.StatusCode ?? response.StatusCode),
            productionGlobalRole = productionBody["globalRole"]?.GetValue<string>(),
            correlation = body["correlationId"] is null || body["correlationId"]!.GetValue<string>()
                == response.Headers.GetValues("X-Correlation-ID").Single(),
        };
        return JsonSerializer.SerializeToNode(result)!;
    }

    private sealed class ParityDirectory(JsonElement testCase) : IDirectoryAdministrationEvidenceProvider
    {
        private readonly string scenario = testCase.GetProperty("directory").GetString()!;
        public Task<DirectoryAdministrationEvidence> GetGroupEvidenceAsync(DirectoryAdministrationEvidenceRequest request, CancellationToken ct = default)
        {
            if (scenario == "mixedProhibitedMember") throw new DirectoryAdministrationEvidenceException("admin_group_invalid", "Synthetic composition veto.");
            var candidate = testCase.GetProperty("configuration").GetString()!.StartsWith("pending", StringComparison.Ordinal);
            var member = candidate ? request.GroupObjectId == ReplacementGroup : scenario != "enabledNonMember";
            var members = member ? new[] { request.ActorObjectId } : [];
            return Task.FromResult(new DirectoryAdministrationEvidence(request.TenantId, request.GroupObjectId,
                scenario == "priorGeneration" ? request.AuthorityVersion - 1 : request.AuthorityVersion, request.ActorObjectId,
                ParityNow.AddSeconds(-1), ParityNow, scenario == "expired" ? ParityNow.AddSeconds(-1) : ParityNow.AddMinutes(3),
                scenario != "partial", true, scenario != "disabledDirectMember", "Member", members, members));
        }
        public Task<IndividualDirectoryAdministrationEvidence> GetIndividualEvidenceAsync(IndividualDirectoryAdministrationEvidenceRequest request, CancellationToken ct = default)
            => Task.FromResult(new IndividualDirectoryAdministrationEvidence(request.TenantId, request.ObjectId, request.AuthorityVersion,
                ParityNow.AddSeconds(-1), ParityNow, ParityNow.AddMinutes(3), true, "Member", scenario != "enabledWorkforceWithoutDirectAdmin"));
        public Task<DirectoryUserEligibilityEvidence> GetUserEvidenceAsync(IndividualDirectoryAdministrationEvidenceRequest request, CancellationToken ct = default)
            => Task.FromResult(new DirectoryUserEligibilityEvidence(request.TenantId, request.ObjectId, request.AuthorityVersion,
                ParityNow.AddSeconds(-1), ParityNow, ParityNow.AddMinutes(3), true, "Member"));
    }
    private static readonly string[] RequiredAreas =
    [
        "auth",
        "access-management",
        "organization-admin",
        "jobs",
        "revocation",
        "mode",
    ];

    [Fact]
    public async Task StackB_MatchesSharedAuthorizationParityFixture()
    {
        var fixturePath = Path.Combine(
            FindRepositoryRoot(),
            "tests",
            "fixtures",
            "authorization-parity-cases.json");
        File.Exists(fixturePath).Should().BeTrue(
            "T075 must provide the shared parity fixture at {0}", fixturePath);

        await using var stream = File.OpenRead(fixturePath);
        using var fixture = await JsonDocument.ParseAsync(stream);
        var cases = ReadCases(fixture.RootElement).ToArray();
        cases.Should().NotBeEmpty("the shared parity fixture must contain executable cases");

        var coveredAreas = cases
            .Select(testCase => CanonicalArea(GetRequiredString(testCase, "area", "surface", "category")))
            .ToHashSet(StringComparer.Ordinal);
        coveredAreas.Should().Contain(RequiredAreas,
            "T077 requires auth, access management, organization admin, jobs, revocation, and mode outcomes");

        foreach (var testCase in cases)
        {
            var caseId = GetRequiredString(testCase, "id", "name");
            try
            {
                using var response = await ExecuteAsync(testCase);
                await AssertResponseAsync(caseId, response, GetRequiredProperty(testCase, "expected"));
            }
            catch (Exception exception)
            {
                throw new InvalidOperationException($"Authorization parity case '{caseId}' failed.", exception);
            }
        }
    }

    private static IEnumerable<JsonElement> ReadCases(JsonElement root)
    {
        var cases = root.ValueKind switch
        {
            JsonValueKind.Array => root,
            JsonValueKind.Object when TryGetProperty(root, out var value, "cases") => value,
            _ => throw new JsonException("The parity fixture must be an array or an object with a cases array."),
        };

        if (cases.ValueKind != JsonValueKind.Array)
            throw new JsonException("The parity fixture cases value must be an array.");

        foreach (var testCase in cases.EnumerateArray())
        {
            if (testCase.ValueKind != JsonValueKind.Object)
                throw new JsonException("Every parity case must be a JSON object.");
            yield return testCase;
        }
    }

    private static async Task<HttpResponseMessage> ExecuteAsync(JsonElement testCase)
    {
        var area = CanonicalArea(GetRequiredString(testCase, "area", "surface", "category"));
        var host = TryGetString(testCase, "host", "stackBHost") ?? DefaultHost(area, testCase);
        var scenario = TryGetString(testCase, "authScenario", "actor", "identity");
        var request = TryGetProperty(testCase, out var requestValue, "request") ? requestValue : testCase;

        return Normalize(host) switch
        {
            "auth" => await ExecuteAuthAsync(request, scenario),
            "access" or "accessmanagement" => await ExecuteAccessAsync(testCase, request, scenario),
            "organization" or "organizationadmin" or "jobs" =>
                await ExecuteOrganizationAsync(request, scenario),
            "simple" or "simplemode" => await ExecuteSimpleAsync(request),
            _ => throw new JsonException($"Unsupported Stack B parity host '{host}'."),
        };
    }

    private static async Task<HttpResponseMessage> ExecuteAuthAsync(JsonElement request, string? scenario)
    {
        using var factory = new EntraAuthEndpointsTests.EntraAuthFactory();
        using var client = factory.CreateClient(ClientOptions());
        if (!string.IsNullOrWhiteSpace(scenario))
            client.DefaultRequestHeaders.Add("X-Test-Auth", scenario);
        return await SendAsync(client, request);
    }

    private static async Task<HttpResponseMessage> ExecuteAccessAsync(
        JsonElement testCase,
        JsonElement request,
        string? scenario)
    {
        using var factory = new EntraAccessManagementEndpointsTests.EntraFactory();
        factory.Repository.Reset();
        if (TryGetProperty(testCase, out var repositoryError, "repositoryError"))
        {
            factory.Repository.NextException = new EntraAccessManagementException(
                GetRequiredString(repositoryError, "code", "error"),
                TryGetString(repositoryError, "message") ?? "Configured parity failure.");
        }

        using var client = factory.CreateClient(ClientOptions());
        if (!string.IsNullOrWhiteSpace(scenario))
            client.DefaultRequestHeaders.Add("X-Test-Auth", scenario);
        return await SendAsync(client, request);
    }

    private static async Task<HttpResponseMessage> ExecuteOrganizationAsync(
        JsonElement request,
        string? scenario)
    {
        using var factory = new OrganizationEndpointsTests.OrganizationFactory();
        await factory.ResetAsync();
        using var client = factory.CreateClient(ClientOptions());
        if (!string.IsNullOrWhiteSpace(scenario))
            client.DefaultRequestHeaders.Add("X-Test-Auth", scenario);
        return await SendAsync(client, request);
    }

    private static async Task<HttpResponseMessage> ExecuteSimpleAsync(JsonElement request)
    {
        using var factory = new EntraAccessManagementEndpointsTests.SimpleFactory();
        using var client = factory.CreateAuthenticatedClient();
        return await SendAsync(client, request);
    }

    private static async Task<HttpResponseMessage> SendAsync(HttpClient client, JsonElement requestDefinition)
    {
        var method = GetRequiredString(requestDefinition, "method");
        var path = GetRequiredString(requestDefinition, "path", "url");
        using var request = new HttpRequestMessage(new HttpMethod(method), path);

        if (TryGetProperty(requestDefinition, out var headers, "headers"))
        {
            if (headers.ValueKind != JsonValueKind.Object)
                throw new JsonException("Request headers must be a JSON object.");
            foreach (var header in headers.EnumerateObject())
                request.Headers.TryAddWithoutValidation(header.Name, header.Value.GetString());
        }

        if (TryGetProperty(requestDefinition, out var body, "body", "json")
            && body.ValueKind is not JsonValueKind.Null and not JsonValueKind.Undefined)
        {
            request.Content = new StringContent(body.GetRawText(), Encoding.UTF8, "application/json");
        }

        return await client.SendAsync(request);
    }

    private static async Task AssertResponseAsync(
        string caseId,
        HttpResponseMessage response,
        JsonElement expected)
    {
        var expectedStatus = GetRequiredInt32(expected, "status", "statusCode");
        ((int)response.StatusCode).Should().Be(expectedStatus, "case {0} must preserve status parity", caseId);

        var content = await response.Content.ReadAsStringAsync();
        var hasExpectedBody = TryGetProperty(expected, out var expectedBody, "body", "json", "publicBody");
        var hasExpectedError = TryGetProperty(expected, out var expectedError, "error");
        var hasPublicFields = TryGetProperty(expected, out var publicFields, "publicFields", "fields");
        var hasAbsentFields = TryGetProperty(expected, out var absentFields, "absentFields");

        if (string.IsNullOrWhiteSpace(content))
        {
            hasExpectedBody.Should().BeFalse("case {0} expected a JSON body but Stack B returned none", caseId);
            hasExpectedError.Should().BeFalse("case {0} expected an error body but Stack B returned none", caseId);
            return;
        }

        JsonDocument actualDocument;
        try
        {
            actualDocument = JsonDocument.Parse(content);
        }
        catch (JsonException exception)
        {
            throw new JsonException($"Case '{caseId}' returned a non-JSON public body: {content}", exception);
        }

        using (actualDocument)
        {
            var actual = actualDocument.RootElement;
            (hasExpectedBody || hasExpectedError || hasPublicFields || hasAbsentFields).Should().BeTrue(
                "case {0} returned JSON, so the fixture must declare its public body or fields", caseId);

            if (hasExpectedBody)
                AssertJsonParity(caseId, "$", actual, expectedBody);

            if (hasExpectedError)
            {
                actual.ValueKind.Should().Be(JsonValueKind.Object, "case {0} error response must be an object", caseId);
                actual.TryGetProperty("error", out var actualError).Should().BeTrue(
                    "case {0} error response must expose error", caseId);
                AssertJsonParity(caseId, "$.error", actualError, expectedError);
            }

            if (hasPublicFields)
                AssertPublicFields(caseId, actual, publicFields, shouldExist: true);
            if (hasAbsentFields)
                AssertPublicFields(caseId, actual, absentFields, shouldExist: false);

            if (actual.ValueKind == JsonValueKind.Object
                && actual.TryGetProperty("correlationId", out var correlationId)
                && response.Headers.TryGetValues("X-Correlation-ID", out var values))
            {
                correlationId.GetString().Should().Be(values.Single(),
                    "case {0} body and header correlation IDs must match", caseId);
            }
        }

        if (TryGetProperty(expected, out var expectedHeaders, "headers"))
        {
            foreach (var header in expectedHeaders.EnumerateObject())
            {
                response.Headers.TryGetValues(header.Name, out var values).Should().BeTrue(
                    "case {0} must return public header {1}", caseId, header.Name);
                AssertStringParity(caseId, $"header {header.Name}", values!.Single(), header.Value.GetString());
            }
        }
    }

    private static void AssertJsonParity(
        string caseId,
        string path,
        JsonElement actual,
        JsonElement expected)
    {
        if (expected.ValueKind == JsonValueKind.String
            && IsMatcher(expected.GetString()))
        {
            AssertMatcher(caseId, path, actual, expected.GetString()!);
            return;
        }

        actual.ValueKind.Should().Be(expected.ValueKind,
            "case {0} field {1} must preserve its public JSON type", caseId, path);

        switch (expected.ValueKind)
        {
            case JsonValueKind.Object:
                var expectedProperties = expected.EnumerateObject().ToArray();
                var actualProperties = actual.EnumerateObject().ToArray();
                actualProperties.Select(property => property.Name).Should().BeEquivalentTo(
                    expectedProperties.Select(property => property.Name),
                    "case {0} field {1} must expose exactly the same public fields", caseId, path);
                foreach (var property in expectedProperties)
                {
                    actual.TryGetProperty(property.Name, out var actualProperty).Should().BeTrue();
                    AssertJsonParity(caseId, $"{path}.{property.Name}", actualProperty, property.Value);
                }
                break;
            case JsonValueKind.Array:
                var expectedItems = expected.EnumerateArray().ToArray();
                var actualItems = actual.EnumerateArray().ToArray();
                actualItems.Should().HaveCount(expectedItems.Length,
                    "case {0} field {1} must preserve public array cardinality", caseId, path);
                for (var index = 0; index < expectedItems.Length; index++)
                    AssertJsonParity(caseId, $"{path}[{index}]", actualItems[index], expectedItems[index]);
                break;
            case JsonValueKind.String:
                actual.GetString().Should().Be(expected.GetString(),
                    "case {0} field {1} must preserve its public value", caseId, path);
                break;
            case JsonValueKind.Number:
                actual.GetRawText().Should().Be(expected.GetRawText(),
                    "case {0} field {1} must preserve its public numeric value", caseId, path);
                break;
            case JsonValueKind.True:
            case JsonValueKind.False:
                actual.GetBoolean().Should().Be(expected.GetBoolean(),
                    "case {0} field {1} must preserve its public boolean value", caseId, path);
                break;
            case JsonValueKind.Null:
                break;
            default:
                throw new JsonException($"Unsupported expected JSON kind at {path}: {expected.ValueKind}.");
        }
    }

    private static void AssertPublicFields(
        string caseId,
        JsonElement actual,
        JsonElement fields,
        bool shouldExist)
    {
        actual.ValueKind.Should().Be(JsonValueKind.Object,
            "case {0} public field assertions require an object response", caseId);
        fields.ValueKind.Should().Be(JsonValueKind.Array,
            "case {0} publicFields and absentFields must be arrays", caseId);

        foreach (var field in fields.EnumerateArray())
        {
            var name = field.GetString() ?? throw new JsonException("Public field names must be strings.");
            actual.TryGetProperty(name, out _).Should().Be(shouldExist,
                "case {0} field {1} public presence must match the shared fixture", caseId, name);
        }
    }

    private static void AssertMatcher(string caseId, string path, JsonElement actual, string matcher)
    {
        switch (Normalize(matcher.Trim('<', '>', '$', '-', '_')))
        {
            case "any":
                return;
            case "uuid":
                actual.ValueKind.Should().Be(JsonValueKind.String);
                Guid.TryParse(actual.GetString(), out _).Should().BeTrue(
                    "case {0} field {1} must be a UUID", caseId, path);
                return;
            case "nonempty":
                actual.ValueKind.Should().Be(JsonValueKind.String);
                actual.GetString().Should().NotBeNullOrWhiteSpace(
                    "case {0} field {1} must be non-empty", caseId, path);
                return;
            case "datetime" or "isodatetime":
                actual.ValueKind.Should().Be(JsonValueKind.String);
                DateTimeOffset.TryParse(actual.GetString(), out _).Should().BeTrue(
                    "case {0} field {1} must be an ISO date-time", caseId, path);
                return;
            default:
                throw new JsonException($"Unsupported parity matcher '{matcher}' at {path}.");
        }
    }

    private static void AssertStringParity(
        string caseId,
        string path,
        string actual,
        string? expected)
    {
        if (expected is not null && IsMatcher(expected))
        {
            using var document = JsonDocument.Parse(JsonSerializer.Serialize(actual));
            AssertMatcher(caseId, path, document.RootElement, expected);
            return;
        }
        actual.Should().Be(expected, "case {0} {1} must preserve its public value", caseId, path);
    }

    private static bool IsMatcher(string? value) => value is not null
        && (value.StartsWith('<') && value.EndsWith('>') || value.StartsWith('$'));

    private static string DefaultHost(string area, JsonElement testCase)
    {
        if (area == "mode" && string.Equals(
                TryGetString(testCase, "mode", "authMode"),
                "simple",
                StringComparison.OrdinalIgnoreCase))
            return "simple";

        return area switch
        {
            "auth" => "auth",
            "access-management" or "revocation" => "access",
            "organization-admin" or "jobs" => "organization",
            "mode" => "auth",
            _ => throw new JsonException($"Unsupported parity area '{area}'."),
        };
    }

    private static string CanonicalArea(string value) => Normalize(value) switch
    {
        "auth" or "authentication" => "auth",
        "access" or "accessmanagement" => "access-management",
        "organization" or "organizationadmin" or "organizationadministration" => "organization-admin",
        "job" or "jobs" => "jobs",
        "revoke" or "revocation" => "revocation",
        "mode" or "modes" or "authmode" or "simplemode" or "simplemodeisolation" => "mode",
        _ => throw new JsonException($"Unsupported parity area '{value}'."),
    };

    private static WebApplicationFactoryClientOptions ClientOptions() => new()
    {
        AllowAutoRedirect = false,
    };

    private static string FindRepositoryRoot()
    {
        foreach (var start in new[] { Directory.GetCurrentDirectory(), AppContext.BaseDirectory })
        {
            var directory = new DirectoryInfo(start);
            while (directory is not null)
            {
                if (File.Exists(Path.Combine(directory.FullName, "package.json"))
                    && Directory.Exists(Path.Combine(directory.FullName, "dotnet"))
                    && Directory.Exists(Path.Combine(directory.FullName, "tests")))
                    return directory.FullName;
                directory = directory.Parent;
            }
        }

        throw new DirectoryNotFoundException("Could not locate the repository root for the shared parity fixture.");
    }

    private static JsonElement GetRequiredProperty(JsonElement value, params string[] names)
    {
        if (TryGetProperty(value, out var property, names))
            return property;
        throw new JsonException($"Missing required property: {string.Join(" or ", names)}.");
    }

    private static string GetRequiredString(JsonElement value, params string[] names) =>
        TryGetString(value, names)
        ?? throw new JsonException($"Missing required string property: {string.Join(" or ", names)}.");

    private static string? TryGetString(JsonElement value, params string[] names)
    {
        if (!TryGetProperty(value, out var property, names)
            || property.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
            return null;
        if (property.ValueKind != JsonValueKind.String)
            throw new JsonException($"Property {string.Join(" or ", names)} must be a string.");
        return property.GetString();
    }

    private static int GetRequiredInt32(JsonElement value, params string[] names)
    {
        var property = GetRequiredProperty(value, names);
        if (property.ValueKind != JsonValueKind.Number || !property.TryGetInt32(out var result))
            throw new JsonException($"Property {string.Join(" or ", names)} must be an integer.");
        return result;
    }

    private static bool TryGetProperty(
        JsonElement value,
        out JsonElement property,
        params string[] names)
    {
        if (value.ValueKind == JsonValueKind.Object)
        {
            foreach (var name in names)
            {
                if (value.TryGetProperty(name, out property))
                    return true;
            }
        }

        property = default;
        return false;
    }

    private static string Normalize(string value) => new(
        value.Where(char.IsLetterOrDigit).Select(char.ToLowerInvariant).ToArray());
}