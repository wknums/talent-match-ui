using Moq;
using TalentMatch.Application.Authorization;
using TalentMatch.Application.Common.Interfaces;
using TalentMatch.Domain.Entities;
using TalentMatch.Domain.Interfaces;
using TalentMatch.Application.Jobs;

namespace TalentMatch.Application.Tests;

public sealed class GroupAdministrationTests
{
    private const string Tenant = "11111111-1111-4111-8111-111111111111";
    private const string Actor = "22222222-2222-4222-8222-222222222222";
    private const string Group = "33333333-3333-4333-8333-333333333333";
    private static CurrentAuthorizationState State(bool unknown, bool member, bool disabled = false)
    {
        var org = new Organization { Id = "org", Name = "Initial" };
        var dept = new Department { Id = "dept", OrganizationId = org.Id, Name = "Initial" };
        var user = new User { Id = Actor, AuthenticationProvider = "entra", EntraTenantId = Tenant,
            EntraObjectId = Actor, Username = "Synthetic", FullName = "Synthetic", PasswordHash = null, IsActive = !disabled };
        var dm = new DepartmentMembership { Id = "dm", UserId = Actor, OrganizationId = org.Id,
            DepartmentId = dept.Id, Department = dept, Organization = org };
        var om = new OrganizationMembership { Id = "om", UserId = Actor, OrganizationId = org.Id,
            Organization = org, DefaultDepartmentMembershipId = dm.Id };
        var now = DateTime.UtcNow;
        return new(new(Tenant, Actor, "Synthetic", "Synthetic", "", DateTimeOffset.UtcNow.AddMinutes(-1),
            new HashSet<string> { "admin" }, new HashSet<string>(), true),
            unknown ? null : user, unknown ? [] : [om], unknown ? [] : [dm],
            [new RoleAssignment { UserId = Actor, TenantId = Tenant, UserObjectId = Actor, Role = "admin", Source = "bootstrap" }],
            [], Tenant, Actor,
            new SystemAdministrationConfiguration { Id = "config", EnvironmentKey = "test", TenantId = Tenant,
                SqlTargetKey = "sql", Mode = "group", GroupObjectId = Group, SystemRoleGroupMappingId = "mapping",
                InitialOrganizationId = org.Id, InitialDepartmentId = dept.Id, AuthorityVersion = 2 },
            new(Tenant, Group, 2, Actor, now.AddSeconds(-30), now.AddSeconds(-20), now.AddMinutes(3),
                true, true, true, "Member", member ? new[] { Actor } : [], member ? new[] { Actor } : []));
    }
    [Theory]
    [InlineData("removed", "assignment_missing")]
    [InlineData("disabled", "identity_disabled")]
    [InlineData("directory-disabled", "identity_disabled")]
    [InlineData("expired", "group_evidence_unavailable")]
    public async Task Revalidates_context_after_automatic_commit(string change, string code)
    {
        var current = new Mock<ICurrentUserService>();
        var users = new Mock<IUserRepository>();
        var access = new Mock<IEntraAccessManagementRepository>();
        var first = State(false, true);
        var second = State(false, change != "removed", change == "disabled");
        if (change == "directory-disabled")
            second = second with { AdministrationEvidence = second.AdministrationEvidence! with { AccountEnabled = false } };
        if (change == "expired")
            second = second with { AdministrationEvidence = second.AdministrationEvidence! with { ExpiresAt = DateTime.UtcNow.AddSeconds(-1) } };
        current.SetupSequence(x => x.GetAuthorizationStateAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync(first).ReturnsAsync(second);
        users.Setup(x => x.UpsertEntraProfileAsync(It.IsAny<User>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync((User user, CancellationToken _) => user);
        var result = await new ResolveUserAuthorizationQueryHandler(current.Object, users.Object, access.Object)
            .Handle(new(), CancellationToken.None);
        Assert.False(result.IsSuccess);
        Assert.Equal(code, result.Error!.Code);
    }

    [Fact]
    public async Task Generation_change_after_context_commit_cannot_publish_old_authority()
    {
        var current = new Mock<ICurrentUserService>();
        var access = new Mock<IEntraAccessManagementRepository>();
        var first = State(false, true);
        var changed = State(false, true);
        changed.AdministrationConfiguration!.AuthorityVersion++;
        current.SetupSequence(x => x.GetAuthorizationStateAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync(first).ReturnsAsync(changed);
        var result = await new ResolveUserAuthorizationQueryHandler(current.Object, Mock.Of<IUserRepository>(), access.Object)
            .Handle(new(), CancellationToken.None);
        Assert.False(result.IsSuccess);
        Assert.Equal("administration_transition_conflict", result.Error!.Code);
    }

    [Fact]
    public void Raw_application_job_policy_uses_verified_group_not_historical_Admin_rows()
    {
        var member = State(false, true) with { Assignments = [] };
        var foreign = new Job { Id = "job", OrganizationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            DepartmentId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" };
        Assert.True(JobAuthorization.CanRead(member, foreign));
        Assert.True(JobAuthorization.CanMutate(member, foreign));
        Assert.False(JobAuthorization.CanRead(State(false, false), foreign));
        Assert.False(JobAuthorization.CanMutate(State(false, false), foreign));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Fresh_member_converges_personal_context_and_ignores_old_bootstrap(bool unknown)
    {
        var current = new Mock<ICurrentUserService>();
        var users = new Mock<IUserRepository>();
        var access = new Mock<IEntraAccessManagementRepository>();
        var first = State(unknown, true);
        var ready = State(false, true);
        current.SetupSequence(x => x.GetAuthorizationStateAsync(It.IsAny<CancellationToken>()))
            .ReturnsAsync(first).ReturnsAsync(ready);
        users.Setup(x => x.UpsertEntraProfileAsync(It.IsAny<User>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync((User user, CancellationToken _) => user);
        access.Setup(x => x.ConvergeSystemAdministratorContextAsync(It.IsAny<ConvergeSystemAdministratorContext>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync(new EntraAccessAggregate(Actor, "Synthetic", "Synthetic", null, true, 1, []));
        var handler = new ResolveUserAuthorizationQueryHandler(current.Object, users.Object, access.Object);
        var result = await handler.Handle(new(), CancellationToken.None);
        Assert.True(result.IsSuccess);
        Assert.Equal("admin", result.Context!.GlobalRole);
        Assert.Equal("system_group", result.Context.AdminEntitlement!.Source);
        Assert.Single(result.Context.Authorizations);
        Assert.Equal("system_group", result.Context.Authorizations[0].AssignmentSource);
        access.Verify(x => x.ConvergeSystemAdministratorContextAsync(It.IsAny<ConvergeSystemAdministratorContext>(), It.IsAny<CancellationToken>()), Times.Once);
    }
    [Theory]
    [InlineData(false, false, "assignment_missing")]
    [InlineData(true, true, "identity_disabled")]
    public async Task Old_Admin_claim_row_or_label_cannot_replace_membership_or_disablement(bool member, bool disabled, string code)
    {
        var current = new Mock<ICurrentUserService>();
        var users = new Mock<IUserRepository>();
        var state = State(false, member, disabled);
        current.Setup(x => x.GetAuthorizationStateAsync(It.IsAny<CancellationToken>())).ReturnsAsync(state);
        users.Setup(x => x.UpsertEntraProfileAsync(It.IsAny<User>(), It.IsAny<CancellationToken>()))
            .ReturnsAsync((User user, CancellationToken _) => user);
        var result = await new ResolveUserAuthorizationQueryHandler(current.Object, users.Object)
            .Handle(new(), CancellationToken.None);
        Assert.False(result.IsSuccess);
        Assert.Equal(code, result.Error!.Code);
    }
}
