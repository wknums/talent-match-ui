using System.Net;
using System.Text;
using System.Text.Json;
using Bunit;
using FluentAssertions;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Rendering;
using Microsoft.Extensions.DependencyInjection;
using TalentMatch.Web.Client.Layout;
using TalentMatch.Web.Client.Services;

namespace TalentMatch.Web.Tests;

public sealed class MainLayoutTests : BunitContext
{
    [Fact]
    public async Task SimpleMode_RouteRefreshRemovesStaleAdminDestinationsInBothMenus()
    {
        var handler = new CurrentUserHandler("admin");
        var browser = new StubNavigationShellBrowser(new(true, false));
        var cut = RenderLayout(browser, new StubNavigationAuditClient(), handler: handler, authMode: "simple");
        cut.WaitForAssertion(() => cut.Markup.Should().Contain("Failure Queue"));
        handler.Role = "recruiter";
        await cut.InvokeAsync(() => Services.GetRequiredService<NavigationManager>().NavigateTo("/jobs/synthetic"));
        cut.WaitForAssertion(() => cut.Markup.Should().NotContain("Failure Queue").And.NotContain(">Settings<"));
        await cut.InvokeAsync(() => cut.FindAll("button").Single(b => b.TextContent.Trim() == "☰").Click());
        cut.WaitForAssertion(() => cut.Markup.Should().NotContain("Manage Users"));
        browser.PersistedDesktopPreferences.Should().BeEmpty();
        cut.Find("[data-testid='navigation-toggle']").GetAttribute("aria-expanded").Should().Be("false");
    }

    [Theory]
    [InlineData("{}")]
    [InlineData("""{"correlationId":"invalid"}""")]
    [InlineData("""{"correlationId":"99999999-9999-4999-8999-999999999999"}""")]
    public async Task AuditTransport_DoesNotInventMissingOrMatchingCorrelation(string outcome)
    {
        using var http = new HttpClient(new NavigationOutcomeHandler(outcome)) { BaseAddress = new("http://localhost") };
        using var api = new ApiClient(http);
        var request = new NavigationAuditRequest(NavigationAuditAction.Collapse, Guid.NewGuid(), DateTimeOffset.UtcNow);
        var action = () => api.RecordNavigationAsync(request);
        await action.Should().ThrowAsync<InvalidOperationException>();
    }

    [Fact]
    public async Task CollapsedShell_RefreshesCurrentAuthorityWithoutChangingRouteFormOrPreference()
    {
        var browser = new StubNavigationShellBrowser(new(true, false));
        var handler = new CurrentUserHandler("admin");
        var probe = new BodyProbeState();
        var audit = new StubNavigationAuditClient();
        var cut = RenderLayout(browser, audit, probe, handler: handler);
        cut.WaitForAssertion(() => cut.Markup.Should().Contain("Settings"));
        await cut.InvokeAsync(() => cut.FindAll("button").Single(b => b.TextContent.Trim() == "☰").Click());
        cut.Markup.Should().Contain("Manage Users");
        var navigation = Services.GetRequiredService<NavigationManager>();
        var uri = navigation.Uri;
        cut.Find("input[data-testid='draft']").Change("unsaved retained value");
        handler.Role = "organization_admin";
        await cut.InvokeAsync(() => Services.GetRequiredService<ApiClient>().GetCurrentUserResultAsync());
        cut.WaitForAssertion(() =>
        {
            cut.Markup.Should().NotContain(">Settings<").And.NotContain("Failure Queue");
            cut.Markup.Should().NotContain("Manage Users");
            cut.Markup.Should().Contain("Organizations").And.Contain("Access management");
        });
        handler.Denied = true;
        await cut.InvokeAsync(() => Services.GetRequiredService<ApiClient>().GetCurrentUserResultAsync());
        cut.WaitForAssertion(() =>
        {
            cut.Find("article").HasAttribute("inert").Should().BeTrue();
            cut.Markup.Should().NotContain("Organizations").And.NotContain("Access management");
        });
        handler.Denied = false;
        handler.Role = "admin";
        await cut.InvokeAsync(() => Services.GetRequiredService<ApiClient>().GetCurrentUserResultAsync());
        cut.WaitForAssertion(() => cut.Markup.Should().Contain("Settings"));
        cut.Find("input[data-testid='draft']").GetAttribute("value").Should().Be("unsaved retained value");
        probe.InitializationCount.Should().Be(1);
        navigation.Uri.Should().Be(uri);
        cut.Find("[data-testid='navigation-toggle']").GetAttribute("aria-expanded").Should().Be("false");
        browser.PersistedDesktopPreferences.Should().BeEmpty();
        audit.Requests.Should().BeEmpty();
    }

    [Fact]
    public async Task PendingAudit_KeepsBodyAndPreferenceUntilOneCorrelatedOutcome()
    {
        var browser = new StubNavigationShellBrowser(new(false, false));
        var audit = new StubNavigationAuditClient();
        var completion = new TaskCompletionSource<NavigationAuditResult>();
        audit.OnRecord = _ => completion.Task;
        var probe = new BodyProbeState();
        var cut = RenderLayout(browser, audit, probe);
        cut.Find("input[data-testid='draft']").Change("draft");
        var pending = cut.InvokeAsync(() => cut.Find("[data-testid='navigation-toggle']").Click());
        cut.WaitForAssertion(() => audit.Requests.Should().ContainSingle());
        cut.Find("[data-testid='navigation-toggle']").GetAttribute("aria-expanded").Should().Be("true");
        browser.PersistedDesktopPreferences.Should().BeEmpty();
        completion.SetResult(new(audit.Requests.Single().CorrelationId));
        await pending;
        cut.WaitForAssertion(() => browser.PersistedDesktopPreferences.Should().Equal(true));
        cut.Find("input[data-testid='draft']").GetAttribute("value").Should().Be("draft");
        probe.InitializationCount.Should().Be(1);
    }

    [Fact]
    public async Task Expired_authority_has_visible_recovery_but_does_not_make_sign_in_inert()
    {
        var browser = new StubNavigationShellBrowser(new(DesktopCollapsed: false, IsCompact: false));
        var cut = RenderLayout(browser, new StubNavigationAuditClient());
        Services.GetRequiredService<ApiClient>().Dispose();
        cut.Render();
        cut.Find("article").HasAttribute("inert").Should().BeTrue();
        cut.FindAll("button").Should().Contain(x => x.TextContent.Contains("Refresh access"));
        await cut.InvokeAsync(() => Services.GetRequiredService<NavigationManager>().NavigateTo("/authentication/login"));
        cut.WaitForAssertion(() => cut.Find("article").HasAttribute("inert").Should().BeFalse());
    }
    private const string OrganizationId = "30000000-0000-4000-8000-000000000001";
    private const string DepartmentId = "40000000-0000-4000-8000-000000000001";

    [Fact]
    public void Toggle_IsASingleControlRenderedOutsideTheCollapsibleRegion()
    {
        var browser = new StubNavigationShellBrowser(new(DesktopCollapsed: false, IsCompact: false));
        var cut = RenderLayout(browser, new StubNavigationAuditClient());

        var toggles = cut.FindAll("[data-testid='navigation-toggle']");
        toggles.Should().ContainSingle("the shell exposes exactly one navigation toggle");

        var toggle = cut.Find("[data-testid='navigation-toggle']");
        var controlledId = toggle.GetAttribute("aria-controls");
        controlledId.Should().NotBeNullOrWhiteSpace();

        var region = cut.Find($"#{controlledId}");
        region.QuerySelector("[data-testid='navigation-toggle']").Should()
            .BeNull("the toggle must stay reachable when the region collapses to zero width");
    }

    [Fact]
    public void Layout_DoesNotRenderUploadActivityOutsideJobPages()
    {
        var browser = new StubNavigationShellBrowser(new(DesktopCollapsed: false, IsCompact: false));
        var cut = RenderLayout(browser, new StubNavigationAuditClient());

        cut.FindAll("#upload-activity").Should().BeEmpty();
        cut.Markup.Should().NotContain("Upload activity");
    }

    [Fact]
    public async Task Toggle_AnnouncesStateThroughAriaExpandedAndItsAccessibleName()
    {
        var browser = new StubNavigationShellBrowser(new(DesktopCollapsed: false, IsCompact: false));
        var cut = RenderLayout(browser, new StubNavigationAuditClient());

        var toggle = cut.Find("[data-testid='navigation-toggle']");
        toggle.GetAttribute("aria-expanded").Should().Be("true");
        AccessibleName(cut).Should().Be("Collapse navigation");

        await cut.InvokeAsync(() => cut.Find("[data-testid='navigation-toggle']").Click());

        cut.WaitForAssertion(() =>
        {
            cut.Find("[data-testid='navigation-toggle']").GetAttribute("aria-expanded").Should().Be("false");
            AccessibleName(cut).Should().Be("Expand navigation");
        });
    }

    [Fact]
    public async Task Toggle_AuditFailure_RetainsPriorStateAndShowsRetryableNotification()
    {
        var browser = new StubNavigationShellBrowser(new(DesktopCollapsed: false, IsCompact: false));
        var audit = new StubNavigationAuditClient
        {
            OnRecord = _ => Task.FromException<NavigationAuditResult>(
                new InvalidOperationException("Audit storage is unavailable.")),
        };
        var cut = RenderLayout(browser, audit);

        await cut.InvokeAsync(() => cut.Find("[data-testid='navigation-toggle']").Click());

        cut.WaitForAssertion(() =>
        {
            var alert = cut.Find("[role='alert']");
            alert.TextContent.Should().NotBeNullOrWhiteSpace();
            cut.Find("[data-testid='navigation-toggle']").GetAttribute("aria-expanded").Should().Be("true");
        });
        cut.FindAll("[data-action='retry-navigation']").Should()
            .NotBeEmpty("an audit failure must be recoverable without a page reload");
        browser.PersistedDesktopPreferences.Should().BeEmpty();
    }

    [Fact]
    public async Task Toggle_KeepsTheRoutedBodyMountedAcrossCollapseAndExpansion()
    {
        var browser = new StubNavigationShellBrowser(new(DesktopCollapsed: false, IsCompact: false));
        var probe = new BodyProbeState();
        var cut = RenderLayout(browser, new StubNavigationAuditClient(), probe);

        probe.InitializationCount.Should().Be(1);

        await cut.InvokeAsync(() => cut.Find("[data-testid='navigation-toggle']").Click());
        cut.WaitForAssertion(() =>
            cut.Find("[data-testid='navigation-toggle']").GetAttribute("aria-expanded").Should().Be("false"));
        await cut.InvokeAsync(() => cut.Find("[data-testid='navigation-toggle']").Click());
        cut.WaitForAssertion(() =>
            cut.Find("[data-testid='navigation-toggle']").GetAttribute("aria-expanded").Should().Be("true"));

        cut.Find("[data-testid='body-probe']").Should().NotBeNull();
        probe.InitializationCount.Should().Be(1, "collapsing navigation must never remount page content");
    }

    [Fact]
    public async Task CompactOverlay_ClosesOnBackdropActivation()
    {
        var browser = new StubNavigationShellBrowser(new(DesktopCollapsed: false, IsCompact: true));
        var cut = RenderLayout(browser, new StubNavigationAuditClient());

        await cut.InvokeAsync(() => cut.Find("[data-testid='navigation-toggle']").Click());
        cut.WaitForElement("[data-testid='navigation-backdrop']");

        await cut.InvokeAsync(() => cut.Find("[data-testid='navigation-backdrop']").Click());

        cut.WaitForAssertion(() =>
            cut.FindAll("[data-testid='navigation-backdrop']").Should().BeEmpty());
        browser.PersistedDesktopPreferences.Should()
            .BeEmpty("the transient overlay is never a persisted desktop preference");
    }

    [Fact]
    public async Task CompactOverlay_ClosesOnEscape()
    {
        var browser = new StubNavigationShellBrowser(new(DesktopCollapsed: false, IsCompact: true));
        var cut = RenderLayout(browser, new StubNavigationAuditClient());

        await cut.InvokeAsync(() => cut.Find("[data-testid='navigation-toggle']").Click());
        cut.WaitForElement("[data-testid='navigation-backdrop']");

        await cut.InvokeAsync(async () => await browser.RaiseEscapePressedAsync());

        cut.WaitForAssertion(() =>
            cut.FindAll("[data-testid='navigation-backdrop']").Should().BeEmpty());
    }

    [Fact]
    public void NavigationLinks_AreLimitedToTheAuthorizedSurfaceForTheSignedInActor()
    {
        var browser = new StubNavigationShellBrowser(new(DesktopCollapsed: false, IsCompact: false));
        var cut = RenderLayout(browser, new StubNavigationAuditClient(), role: "organization_admin");

        cut.WaitForAssertion(() => cut.Markup.Should().Contain("Access management"));
        cut.Markup.Should().Contain("Organizations");
        cut.Markup.Should().NotContain("Failure Queue");
        cut.Markup.Should().NotContain(">Settings<");
    }

    [Fact]
    public void Navigation_GlobalAdminSeesOptionalUploadSettings()
    {
        var browser = new StubNavigationShellBrowser(new(DesktopCollapsed: false, IsCompact: false));
        var cut = RenderLayout(browser, new StubNavigationAuditClient(), role: "admin");
        cut.WaitForAssertion(() =>
        {
            cut.Markup.Should().Contain("Settings");
            cut.Find(".navbar-brand-logo").GetAttribute("src")
                .Should().Be("images/logo_1_puzzle.png");
        });
    }

    [Fact]
    public void About_ShowsTheDeployedReleaseAndUtcBuildDate()
    {
        var browser = new StubNavigationShellBrowser(new(DesktopCollapsed: false, IsCompact: false));
        var cut = RenderLayout(browser, new StubNavigationAuditClient());

        cut.Find("[data-testid='about-button']").Click();

        cut.WaitForAssertion(() =>
        {
            cut.Find("[role='dialog']").TextContent.Should().Contain("About TalentMatch");
            cut.Find("[data-testid='about-release']").TextContent.Should().Be("20261016112416-abc1234");
            cut.Find("[data-testid='about-build-date']").TextContent.Should().Be("2026-10-16 11:24:16 UTC");
        });
    }

    private static string AccessibleName(IRenderedComponent<MainLayout> cut)
    {
        var toggle = cut.Find("[data-testid='navigation-toggle']");
        return (toggle.GetAttribute("aria-label") ?? toggle.TextContent).Trim();
    }

    private IRenderedComponent<MainLayout> RenderLayout(
        StubNavigationShellBrowser browser,
        StubNavigationAuditClient audit,
        BodyProbeState? probe = null,
        string role = "admin",
        CurrentUserHandler? handler = null,
        string authMode = "entra")
    {
        var configuration = new PublicAuthConfiguration(
            authMode,
            TenantId: "10000000-0000-4000-8000-000000000001",
            ClientId: "client-id",
            Authority: "https://login.microsoftonline.com/tenant",
            ApiScope: "api://talentmatch/access_as_user",
            ApiBaseAddress: "http://localhost/");
        handler ??= new CurrentUserHandler(role);
        handler.Simple = authMode == "simple";
        var client = new HttpClient(handler)
        {
            BaseAddress = new Uri("http://localhost"),
        };
        Services.AddSingleton(configuration);
        var api = new ApiClient(client, configuration);
        Services.AddSingleton(api);
        Services.AddSingleton(new BuildInfoService(client));
        Services.AddSingleton(new UploadCoordinator(api));
        Services.AddSingleton<INavigationShellBrowser>(browser);
        Services.AddSingleton<INavigationAuditClient>(audit);
        Services.AddScoped(provider => new NavigationShellState(
            provider.GetRequiredService<INavigationShellBrowser>(),
            provider.GetRequiredService<INavigationAuditClient>()));

        var state = probe ?? new BodyProbeState();
        return Render<MainLayout>(parameters => parameters
            .Add(layout => layout.Body, builder =>
            {
                builder.OpenComponent<BodyProbe>(0);
                builder.AddComponentParameter(1, nameof(BodyProbe.State), state);
                builder.CloseComponent();
            }));
    }

    private sealed class BodyProbeState
    {
        public int InitializationCount { get; set; }
    }

    private sealed class BodyProbe : ComponentBase
    {
        [Parameter] public BodyProbeState State { get; set; } = default!;
        private string draft = "";

        protected override void OnInitialized() => State.InitializationCount++;

        protected override void BuildRenderTree(RenderTreeBuilder builder)
        {
            builder.OpenElement(0, "div");
            builder.AddAttribute(1, "data-testid", "body-probe");
            builder.AddContent(2, "Routed page content");
            builder.CloseElement();
            builder.OpenElement(3, "input");
            builder.AddAttribute(4, "data-testid", "draft");
            builder.AddAttribute(5, "value", draft);
            builder.AddAttribute(6, "onchange", EventCallback.Factory.Create<ChangeEventArgs>(this, e => draft = e.Value?.ToString() ?? ""));
            builder.CloseElement();
        }
    }

    private sealed class StubNavigationShellBrowser(NavigationShellBrowserSnapshot initialState)
        : INavigationShellBrowser
    {
        private Func<bool, ValueTask>? _breakpointChanged;
        private Func<ValueTask>? _escapePressed;

        public List<bool> PersistedDesktopPreferences { get; } = [];

        public ValueTask<NavigationShellBrowserSnapshot> InitializeAsync(
            Func<bool, ValueTask> breakpointChanged,
            Func<ValueTask> escapePressed,
            CancellationToken cancellationToken = default)
        {
            _breakpointChanged = breakpointChanged;
            _escapePressed = escapePressed;
            return ValueTask.FromResult(initialState);
        }

        public ValueTask PersistDesktopCollapsedAsync(
            bool collapsed,
            CancellationToken cancellationToken = default)
        {
            PersistedDesktopPreferences.Add(collapsed);
            return ValueTask.CompletedTask;
        }

        public ValueTask RaiseBreakpointChangedAsync(bool isCompact)
            => _breakpointChanged?.Invoke(isCompact) ?? ValueTask.CompletedTask;

        public ValueTask RaiseEscapePressedAsync()
            => _escapePressed?.Invoke() ?? ValueTask.CompletedTask;

        public ValueTask DisposeAsync()
        {
            _breakpointChanged = null;
            _escapePressed = null;
            return ValueTask.CompletedTask;
        }
    }

    private sealed class StubNavigationAuditClient : INavigationAuditClient
    {
        public List<NavigationAuditRequest> Requests { get; } = [];
        public Func<NavigationAuditRequest, Task<NavigationAuditResult>>? OnRecord { get; set; }

        public Task<NavigationAuditResult> RecordNavigationAsync(
            NavigationAuditRequest request,
            CancellationToken cancellationToken = default)
        {
            Requests.Add(request);
            return OnRecord?.Invoke(request)
                ?? Task.FromResult(new NavigationAuditResult(request.CorrelationId));
        }
    }

    private sealed class CurrentUserHandler(string role) : HttpMessageHandler
    {
        public string Role { get; set; } = role;
        public bool Denied { get; set; }
        public bool Simple { get; set; }
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            var path = request.RequestUri?.AbsolutePath ?? string.Empty;
            if (path.EndsWith("/build-info.json", StringComparison.Ordinal))
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(
                        """{"version":"20261016112416-abc1234","createdAtUtc":"2026-10-16T11:24:16Z","source":"test"}""",
                        Encoding.UTF8,
                        "application/json"),
                });
            }

            if (!path.EndsWith("/api/auth/me", StringComparison.Ordinal))
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NoContent)
                {
                    Content = new StringContent(string.Empty),
                });
            }

            return Task.FromResult(new HttpResponseMessage(Denied ? HttpStatusCode.Forbidden : HttpStatusCode.OK)
            {
                Content = new StringContent(Denied ? """{"error":"assignment_missing","message":"Access removed"}"""
                    : Simple ? JsonSerializer.Serialize(new { id = "synthetic", username = "synthetic", fullName = "Actor", role = Role })
                    : Authorization(Role), Encoding.UTF8, "application/json"),
            });
        }

        private static string Authorization(string role) => JsonSerializer.Serialize(new
        {
            userId = "user-1",
            tenantId = "10000000-0000-4000-8000-000000000001",
            objectId = "10000000-0000-4000-8000-000000000002",
            username = "actor@example.com",
            fullName = "Signed In Actor",
            email = "actor@example.com",
            globalRole = role == "admin" ? "admin" : null,
            authorizationVersion = 3,
            memberships = new[]
            {
                new
                {
                    organizationId = OrganizationId,
                    organizationName = "Primary",
                    defaultDepartmentId = DepartmentId,
                    departments = new[] { new { departmentId = DepartmentId, departmentName = "Engineering" } },
                },
            },
            authorizations = role == "admin"
                ? Array.Empty<object>()
                : new[]
                {
                    new
                    {
                        role,
                        roleLabel = "Organization Admin",
                        organizationId = OrganizationId,
                        departmentId = (string?)null,
                        assignmentSource = "delegated",
                    },
                },
            tokenIssuedAt = DateTimeOffset.UtcNow,
            refreshRequiredAt = DateTimeOffset.UtcNow.AddMinutes(3),
            administrationMode = "group",
            authorityVersion = 2,
            adminEntitlement = role == "admin" ? new { source = "system_group", evaluatedAt = DateTimeOffset.UtcNow,
                validUntil = DateTimeOffset.UtcNow.AddMinutes(3) } : null,
        });
    }

    private sealed class NavigationOutcomeHandler(string outcome) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(outcome, Encoding.UTF8, "application/json"),
            });
    }
}
