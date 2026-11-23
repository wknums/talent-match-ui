using FluentAssertions;
using TalentMatch.Web.Client.Services;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;

namespace TalentMatch.Web.Tests;

public sealed class AuthorizationContextConversionTests
{
    [Fact]
    public async Task Overlapping_access_checks_share_a_request_but_completed_results_are_not_cached()
    {
        var clock = new ManualClock();
        var completion = new TaskCompletionSource<HttpResponseMessage>(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls = 0;
        using var http = new HttpClient(new AsyncHandler(() => Interlocked.Increment(ref calls) == 1
            ? completion.Task
            : Task.FromResult(new HttpResponseMessage(HttpStatusCode.Forbidden)
            {
                Content = JsonContent.Create(new { error = "identity_disabled", message = "Access was removed." }),
            }))) { BaseAddress = new("http://localhost/") };
        using var api = new ApiClient(http, new PublicAuthConfiguration("entra", ApiBaseAddress: "http://localhost/"), clock);

        var signIn = api.GetCurrentUserResultAsync();
        var menu = api.GetCurrentUserAsync();
        var page = api.GetCurrentUserResultAsync();
        calls.Should().Be(1);
        completion.SetResult(ContextResponse(CreateContext(clock)));

        var results = await Task.WhenAll(signIn, page);
        results.Should().OnlyContain(result => result.StatusCode == 200 && result.User != null && result.ErrorCode == null);
        (await menu)!.Role.Should().Be("admin");
        api.CurrentAuthorizationContext.Should().NotBeNull();

        var refreshed = await api.GetCurrentUserResultAsync();
        calls.Should().Be(2);
        refreshed.StatusCode.Should().Be(403);
        refreshed.ErrorCode.Should().Be("identity_disabled");
        refreshed.User.Should().BeNull();
        api.CurrentAuthorizationContext.Should().BeNull();
    }

    [Fact]
    public async Task Concurrent_transport_failure_reaches_all_callers_and_allows_another_attempt()
    {
        var clock = new ManualClock();
        var completion = new TaskCompletionSource<HttpResponseMessage>(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls = 0;
        using var http = new HttpClient(new AsyncHandler(() => Interlocked.Increment(ref calls) == 1
            ? completion.Task
            : Task.FromResult(ContextResponse(CreateContext(clock))))) { BaseAddress = new("http://localhost/") };
        using var api = new ApiClient(http, new PublicAuthConfiguration("entra", ApiBaseAddress: "http://localhost/"), clock);

        var first = api.GetCurrentUserResultAsync();
        var second = api.GetCurrentUserResultAsync();
        completion.SetException(new HttpRequestException("Sign-in service is unreachable."));

        await Assert.ThrowsAsync<HttpRequestException>(() => first);
        await Assert.ThrowsAsync<HttpRequestException>(() => second);
        calls.Should().Be(1);
        api.CurrentAuthorizationContext.Should().BeNull();
        (await api.GetCurrentUserResultAsync()).User.Should().NotBeNull();
        calls.Should().Be(2);
    }

    [Fact]
    public async Task Overlapping_checks_preserve_server_conflicts_without_automatic_retry()
    {
        var clock = new ManualClock();
        var completion = new TaskCompletionSource<HttpResponseMessage>(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls = 0;
        using var http = new HttpClient(new AsyncHandler(() =>
        {
            Interlocked.Increment(ref calls);
            return completion.Task;
        })) { BaseAddress = new("http://localhost/") };
        using var api = new ApiClient(http, new PublicAuthConfiguration("entra", ApiBaseAddress: "http://localhost/"), clock);

        var first = api.GetCurrentUserResultAsync();
        var second = api.GetCurrentUserResultAsync();
        completion.SetResult(new(HttpStatusCode.Conflict)
        {
            Content = JsonContent.Create(new
            {
                error = "administration_transition_conflict",
                message = "The committed authority changed.",
                correlationId = "server-correlation",
            }),
        });

        var results = await Task.WhenAll(first, second);
        calls.Should().Be(1);
        results.Should().OnlyContain(result => result.User == null
            && result.StatusCode == 409
            && result.ErrorCode == "administration_transition_conflict"
            && result.Message == "The committed authority changed."
            && result.CorrelationId == "server-correlation");
        api.CurrentAuthorizationContext.Should().BeNull();
    }

    [Theory]
    [InlineData(HttpStatusCode.OK, HttpStatusCode.OK)]
    [InlineData(HttpStatusCode.Forbidden, HttpStatusCode.OK)]
    [InlineData(HttpStatusCode.OK, HttpStatusCode.Forbidden)]
    public async Task Superseded_checks_return_current_access_without_restoring_old_authority(
        HttpStatusCode staleStatus, HttpStatusCode currentStatus)
    {
        var clock = new ManualClock();
        var initial = CreateContext(clock) with { RefreshRequiredAt = clock.Now.AddSeconds(1) };
        var current = CreateContext(clock) with
        {
            GlobalRole = null,
            Authorizations = [new("recruiter", "Recruiter", "organization", "department", "delegated")],
            AdminEntitlement = null,
        };
        var completion = new TaskCompletionSource<HttpResponseMessage>(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls = 0;
        using var http = new HttpClient(new AsyncHandler(() => Interlocked.Increment(ref calls) switch
        {
            1 => Task.FromResult(ContextResponse(initial)),
            2 => completion.Task,
            _ => Task.FromResult(currentStatus == HttpStatusCode.OK
                ? ContextResponse(current)
                : new(HttpStatusCode.Forbidden) { Content = JsonContent.Create(new { error = "identity_disabled" }) }),
        })) { BaseAddress = new("http://localhost/") };
        using var api = new ApiClient(http, new PublicAuthConfiguration("entra", ApiBaseAddress: "http://localhost/"), clock);
        (await api.GetCurrentUserResultAsync()).User!.Role.Should().Be("admin");

        var pending = api.GetCurrentUserResultAsync();
        clock.Advance(TimeSpan.FromSeconds(1));
        calls.Should().Be(3, "expiry must start a new check rather than join an invalidated request");
        api.CurrentAuthorizationContext?.ToUserInfo().Role.Should().Be(currentStatus == HttpStatusCode.OK ? "recruiter" : null);
        completion.SetResult(staleStatus == HttpStatusCode.OK
            ? ContextResponse(initial with { RefreshRequiredAt = clock.Now.AddMinutes(1) })
            : new(staleStatus) { Content = JsonContent.Create(new { error = "assignment_missing" }) });

        var result = await pending;
        result.StatusCode.Should().Be((int)currentStatus);
        result.User?.Role.Should().Be(currentStatus == HttpStatusCode.OK ? "recruiter" : null);
        result.ErrorCode.Should().Be(currentStatus == HttpStatusCode.OK ? null : "identity_disabled");
        api.CurrentAuthorizationContext?.ToUserInfo().Role.Should().Be(currentStatus == HttpStatusCode.OK ? "recruiter" : null);
    }

    private static AuthorizationContextResponse CreateContext(ManualClock clock) =>
        new("user", "tenant", "object", "Synthetic", "Synthetic", null,
            "admin", 0, [], [new("admin", "Admin", null, null, "system_group")], clock.Now, clock.Now.AddMinutes(1),
            "group", 2, new("system_group", clock.Now, clock.Now.AddMinutes(1)));

    private static HttpResponseMessage ContextResponse(AuthorizationContextResponse context) =>
        new(HttpStatusCode.OK) { Content = JsonContent.Create(context) };

    private sealed class AsyncHandler(Func<Task<HttpResponseMessage>> reply) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token) => reply();
    }

    [Fact]
    public async Task Client_deadline_drops_authority_and_failed_refresh_never_restores_it()
    {
        var clock = new ManualClock();
        var calls = 0;
        var context = new AuthorizationContextResponse("user", "tenant", "object", "Synthetic", "Synthetic", null,
            "admin", 0, [], [new("admin", "Admin", null, null, "system_group")], clock.Now, clock.Now.AddSeconds(1),
            "group", 2, new("system_group", clock.Now, clock.Now.AddSeconds(1)));
        using var http = new HttpClient(new Handler(() => Interlocked.Increment(ref calls) == 1
            ? new(HttpStatusCode.OK) { Content = new StringContent(JsonSerializer.Serialize(context, new JsonSerializerOptions(JsonSerializerDefaults.Web)), Encoding.UTF8, "application/json") }
            : new(HttpStatusCode.Forbidden) { Content = new StringContent("{\"error\":\"assignment_missing\"}") }))
        { BaseAddress = new Uri("http://localhost/") };
        using var api = new ApiClient(http, new PublicAuthConfiguration("entra", ApiBaseAddress: "http://localhost/"), clock);
        (await api.GetCurrentUserResultAsync()).User!.Role.Should().Be("admin");
        api.CurrentAuthorizationContext.Should().NotBeNull();
        clock.Advance(TimeSpan.FromSeconds(1));
        api.CurrentAuthorizationContext.Should().BeNull();
        calls.Should().Be(2);
    }
    private sealed class Handler(Func<HttpResponseMessage> reply) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token) => Task.FromResult(reply());
    }
    private sealed class ManualClock : TimeProvider
    {
        public DateTimeOffset Now = DateTimeOffset.UtcNow;
        private FakeTimer? _timer;
        public override DateTimeOffset GetUtcNow() => Now;
        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period) =>
            _timer = new(callback, state);
        public void Advance(TimeSpan by) { Now += by; _timer?.Fire(); }
        private sealed class FakeTimer(TimerCallback callback, object? state) : ITimer
        {
            private bool _active = true;
            public void Fire() { if (_active) callback(state); }
            public bool Change(TimeSpan dueTime, TimeSpan period) => _active;
            public void Dispose() => _active = false;
            public ValueTask DisposeAsync() { Dispose(); return ValueTask.CompletedTask; }
        }
    }
    [Fact]
    public void Null_global_role_never_recovers_Admin_from_a_historical_authorization()
    {
        var now = DateTimeOffset.UtcNow;
        var context = new AuthorizationContextResponse("user", "tenant", "object", "Synthetic", "Synthetic", null,
            null, 0, [], [new("admin", "Admin", null, null, "bootstrap")], now, now.AddMinutes(1));
        context.ToUserInfo().Role.Should().NotBe("admin");
    }

    [Fact]
    public void ToUserInfo_UsesExplicitDefaultInsteadOfDepartmentOrAssignmentOrder()
    {
        var issuedAt = DateTimeOffset.Parse("2026-07-31T10:00:00Z");
        var context = new AuthorizationContextResponse(
            "user-1",
            "tenant-1",
            "object-1",
            "ada@example.com",
            "Ada Lovelace",
            "ada@example.com",
            null,
            7,
            [new OrganizationMembershipResponse(
                "organization-1",
                "Analytical Engines",
                "department-default",
                [
                    new DepartmentMembershipResponse("department-first", "First by array order"),
                    new DepartmentMembershipResponse("department-default", "Explicit default"),
                ])],
            [new ScopedAuthorizationResponse(
                "recruiter",
                "Recruiter",
                "organization-1",
                "department-first",
                "delegated")],
            issuedAt,
            issuedAt.AddMinutes(15));

        var user = context.ToUserInfo();

        user.Department.Should().Be("Explicit default");
    }
}