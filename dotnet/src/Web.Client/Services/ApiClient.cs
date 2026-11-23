using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Components.WebAssembly.Authentication;

namespace TalentMatch.Web.Client.Services;

public class ApiException : Exception
{
    public int StatusCode { get; }
    public string? ErrorCode { get; }
    public string? CorrelationId { get; }

    public ApiException(
        string message,
        int statusCode,
        string? errorCode = null,
        string? correlationId = null) : base(message)
    {
        StatusCode = statusCode;
        ErrorCode = errorCode;
        CorrelationId = correlationId;
    }
}

public class ApiClient : INavigationAuditClient, IDisposable
{
    private readonly HttpClient _http;
    private readonly PublicAuthConfiguration _authConfiguration;
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private readonly TimeProvider _clock;
    private ITimer? _authorizationTimer;
    private AuthorizationContextResponse? _authorizationContext;
    private long _authorizationEpoch;
    private readonly object _authorizationRequestLock = new();
    private Task<CurrentUserResult>? _authorizationRequest;
    private long _authorizationRequestEpoch;
    private bool _refreshingAuthorization;
    private bool _disposed;
    public event Action? AuthorizationChanged;
    public AuthorizationContextResponse? CurrentAuthorizationContext =>
        _authorizationContext is { } context && context.RefreshRequiredAt > _clock.GetUtcNow() ? context : null;

    public ApiClient(HttpClient http)
        : this(http, PublicAuthConfiguration.Simple(http.BaseAddress?.ToString() ?? "http://localhost/"))
    {
    }

    public ApiClient(HttpClient http, PublicAuthConfiguration authConfiguration) : this(http, authConfiguration, TimeProvider.System) { }

    public ApiClient(HttpClient http, PublicAuthConfiguration authConfiguration, TimeProvider clock)
    {
        _http = http;
        _authConfiguration = authConfiguration;
        _clock = clock;
    }

    private async Task EnsureSuccessOrThrowAsync(HttpResponseMessage response, string fallbackMessage)
    {
        if (response.IsSuccessStatusCode) return;

        var correlationId = response.Headers.TryGetValues("X-Correlation-ID", out var values)
            ? values.FirstOrDefault()
            : null;
        var details = new ApiErrorDetails(fallbackMessage, null, correlationId);
        try
        {
            var body = await response.Content.ReadAsStringAsync();
            if (!string.IsNullOrWhiteSpace(body))
                details = ExtractErrorDetails(body, fallbackMessage, correlationId);
        }
        catch { /* use fallback */ }

        if (_authConfiguration.IsEntra && (int)response.StatusCode is 401 or 403)
            InvalidateAuthorization(refresh: true);
        throw new ApiException(details.Message, (int)response.StatusCode, details.ErrorCode, details.CorrelationId);
    }

    private void SetAuthorizationContext(AuthorizationContextResponse context)
    {
        _authorizationTimer?.Dispose();
        _authorizationContext = context;
        var delay = context.RefreshRequiredAt - _clock.GetUtcNow();
        if (delay <= TimeSpan.Zero) { InvalidateAuthorization(refresh: false); return; }
        _authorizationTimer = _clock.CreateTimer(_ => InvalidateAuthorization(refresh: true), null, delay, Timeout.InfiniteTimeSpan);
        NotifyAuthorizationChanged();
    }

    private void InvalidateAuthorization(bool refresh)
    {
        if (_disposed || _authorizationContext is null) return;
        Interlocked.Increment(ref _authorizationEpoch);
        _authorizationContext = null;
        _authorizationTimer?.Dispose();
        _authorizationTimer = null;
        NotifyAuthorizationChanged();
        if (refresh && !_refreshingAuthorization) _ = RefreshAuthorizationAsync();
    }
    private async Task RefreshAuthorizationAsync()
    {
        _refreshingAuthorization = true;
        try { await GetCurrentUserResultAsync(); }
        catch { /* Remain without authority on network/provider failure. */ }
        finally { _refreshingAuthorization = false; }
    }
    private void NotifyAuthorizationChanged()
    {
        foreach (var listener in AuthorizationChanged?.GetInvocationList() ?? [])
            try { ((Action)listener)(); } catch { /* A UI listener cannot turn denial into success. */ }
    }
    public void Dispose()
    {
        _disposed = true;
        _authorizationTimer?.Dispose();
        _authorizationContext = null;
        AuthorizationChanged = null;
    }

    private static ApiErrorDetails ExtractErrorDetails(
        string body,
        string fallbackMessage,
        string? headerCorrelationId = null)
    {
        try
        {
            using var document = JsonDocument.Parse(body);
            var root = document.RootElement;

            if (root.ValueKind == JsonValueKind.String)
                return new(root.GetString() ?? fallbackMessage, null, headerCorrelationId);

            if (root.ValueKind == JsonValueKind.Object)
            {
                var correlationId = root.TryGetProperty("correlationId", out var correlation)
                    && correlation.ValueKind == JsonValueKind.String
                        ? correlation.GetString()
                        : headerCorrelationId;
                var errorCode = root.TryGetProperty("error", out var error)
                    && error.ValueKind == JsonValueKind.String
                        ? error.GetString()
                        : root.TryGetProperty("code", out var code) && code.ValueKind == JsonValueKind.String
                            ? code.GetString()
                            : null;

                if (root.TryGetProperty("message", out var canonicalMessage)
                    && canonicalMessage.ValueKind == JsonValueKind.String)
                {
                    return new(
                        canonicalMessage.GetString() ?? fallbackMessage,
                        errorCode,
                        correlationId);
                }

                if (root.TryGetProperty("errors", out var errors) && errors.ValueKind == JsonValueKind.Object)
                {
                    var messages = errors.EnumerateObject()
                        .SelectMany(property => property.Value.ValueKind == JsonValueKind.Array
                            ? property.Value.EnumerateArray()
                                .Where(item => item.ValueKind == JsonValueKind.String)
                                .Select(item => item.GetString())
                                .Where(message => !string.IsNullOrWhiteSpace(message))
                                .Select(message => $"{property.Name}: {message}")
                            : Enumerable.Empty<string>())
                        .ToList();

                    if (messages.Count > 0)
                        return new(string.Join(" ", messages), errorCode, correlationId);
                }

                if (root.TryGetProperty("detail", out var detail) && detail.ValueKind == JsonValueKind.String)
                    return new(detail.GetString() ?? fallbackMessage, errorCode, correlationId);

                if (root.TryGetProperty("title", out var title) && title.ValueKind == JsonValueKind.String)
                    return new(title.GetString() ?? fallbackMessage, errorCode, correlationId);

                if (!string.IsNullOrWhiteSpace(errorCode))
                    return new(errorCode, errorCode, correlationId);
            }
        }
        catch
        {
            // Fall back to the raw response body when it is not valid JSON.
        }

        return new(fallbackMessage, null, headerCorrelationId);
    }

    // Auth
    public async Task<UserInfo?> LoginAsync(string username, string password)
    {
        var response = await _http.PostAsJsonAsync("/api/auth/login", new { Username = username, Password = password });
        if (!response.IsSuccessStatusCode) return null;
        return await response.Content.ReadFromJsonAsync<UserInfo>();
    }

    public async Task LogoutAsync()
    {
        var response = await _http.PostAsync("/api/auth/logout", null);
        if (_authConfiguration.IsEntra)
            await EnsureSuccessOrThrowAsync(response, "Failed to record logout.");
    }

    public async Task<UserInfo?> GetCurrentUserAsync()
    {
        try
        {
            return (await GetCurrentUserResultAsync()).User;
        }
        catch (AccessTokenNotAvailableException) when (_authConfiguration.IsEntra)
        {
            return null;
        }
        catch when (_authConfiguration.IsSimple)
        {
            return null;
        }
    }

    public Task<CurrentUserResult> GetCurrentUserResultAsync()
    {
        if (!_authConfiguration.IsEntra)
            return FetchCurrentUserResultAsync(0);

        TaskCompletionSource<CurrentUserResult> completion;
        long epoch;
        lock (_authorizationRequestLock)
        {
            epoch = Interlocked.Read(ref _authorizationEpoch);
            if (_authorizationRequest is { IsCompleted: false } && _authorizationRequestEpoch == epoch)
                return _authorizationRequest;

            // Publish before starting I/O because authorization notifications can re-enter this method.
            completion = new(TaskCreationOptions.RunContinuationsAsynchronously);
            _authorizationRequest = completion.Task;
            _authorizationRequestEpoch = epoch;
        }

        _ = CompleteCurrentUserRequestAsync(completion, epoch);
        return completion.Task;
    }

    private async Task CompleteCurrentUserRequestAsync(TaskCompletionSource<CurrentUserResult> completion, long epoch)
    {
        try
        {
            completion.SetResult(await FetchCurrentUserResultAsync(epoch));
        }
        catch (OperationCanceledException exception)
        {
            completion.SetCanceled(exception.CancellationToken);
        }
        catch (Exception exception)
        {
            completion.SetException(exception);
        }
    }

    private async Task<CurrentUserResult> FetchCurrentUserResultAsync(long epoch)
    {
        using var response = await _http.GetAsync("/api/auth/me");
        var headerCorrelationId = response.Headers.TryGetValues("X-Correlation-ID", out var values)
            ? values.FirstOrDefault()
            : null;

        if (!response.IsSuccessStatusCode)
        {
            var body = await response.Content.ReadAsStringAsync();
            if (_authConfiguration.IsEntra)
            {
                ObjectDisposedException.ThrowIf(_disposed, this);
                if (epoch != Interlocked.Read(ref _authorizationEpoch))
                    return await GetCurrentUserResultAsync();
                InvalidateAuthorization(refresh: false);
            }
            var details = string.IsNullOrWhiteSpace(body)
                ? new ApiErrorDetails("Sign in is required.", null, headerCorrelationId)
                : ExtractErrorDetails(body, "Sign in is required.", headerCorrelationId);
            return new(null, (int)response.StatusCode, details.ErrorCode, details.Message, details.CorrelationId);
        }

        if (_authConfiguration.IsEntra)
        {
            var context = await response.Content.ReadFromJsonAsync<AuthorizationContextResponse>(JsonOptions);
            if (context is null)
                throw new ApiException("The authorization context response was empty.", 200, correlationId: headerCorrelationId);

            ObjectDisposedException.ThrowIf(_disposed, this);
            if (epoch != Interlocked.Read(ref _authorizationEpoch))
                return await GetCurrentUserResultAsync();
            if (context.RefreshRequiredAt <= _clock.GetUtcNow())
            {
                InvalidateAuthorization(refresh: false);
                return new(null, 403, "group_evidence_unavailable", "Current access has expired. Retry.", headerCorrelationId);
            }
            SetAuthorizationContext(context);
            return new(context.ToUserInfo(), 200, null, null, headerCorrelationId);
        }

        var user = await response.Content.ReadFromJsonAsync<UserInfo>(JsonOptions);
        return new(user, 200, null, null, headerCorrelationId);
    }

    public async Task<IReadOnlyList<OrganizationAdministrationOrganization>> ListJobScopeOrganizationsAsync()
    {
        var response = await _http.GetAsync("/api/auth/me");
        var context = await ReadRequiredResponseAsync<AuthorizationContextResponse>(
            response, "Failed to load authorized job scopes.");
        var recruiterScopes = context.Authorizations
            .Where(authorization =>
                authorization.Role == "recruiter"
                && authorization.OrganizationId is not null
                && authorization.DepartmentId is not null)
            .Select(authorization => (authorization.OrganizationId!, authorization.DepartmentId!))
            .ToHashSet();
        var organizations = context.Memberships
            .Where(membership => recruiterScopes.Any(scope => scope.Item1 == membership.OrganizationId))
            .Select(membership => new OrganizationAdministrationOrganization(
                membership.OrganizationId,
                membership.OrganizationName,
                "active",
                membership.Departments
                    .Where(department => recruiterScopes.Contains((membership.OrganizationId, department.DepartmentId)))
                    .Select(department => new OrganizationAdministrationDepartment(
                        department.DepartmentId,
                        membership.OrganizationId,
                        department.DepartmentName,
                        "active"))
                    .ToArray()))
            .ToDictionary(organization => organization.Id, StringComparer.OrdinalIgnoreCase);

        var hasAdministrativeScope = context.GlobalRole == "admin"
            || context.Authorizations.Any(authorization => authorization.Role == "organization_admin");
        if (hasAdministrativeScope)
        {
            foreach (var organization in await ListOrganizationsAsync())
                organizations[organization.Id] = organization;
        }

        return organizations.Values.OrderBy(organization => organization.Name).ToArray();
    }

    public async Task<bool> ChangePasswordAsync(string currentPassword, string newPassword)
    {
        var response = await _http.PostAsJsonAsync("/api/auth/change-password", new { CurrentPassword = currentPassword, NewPassword = newPassword });
        return response.IsSuccessStatusCode;
    }

    public async Task RequestPasswordResetFromLoginAsync(string username, string? reason = null)
    {
        var response = await _http.PostAsJsonAsync("/api/auth/request-password-reset", new { Username = username, Reason = reason });
        await EnsureSuccessOrThrowAsync(response, "Failed to submit password reset request.");
    }

    // Users
    public async Task<List<UserInfo>> GetUsersAsync()
        => await _http.GetFromJsonAsync<List<UserInfo>>("/api/users") ?? new();

    public async Task CreateUserAsync(string username, string role, string department, string password, string fullName, string email)
    {
        var response = await _http.PostAsJsonAsync("/api/users", new { Username = username, Role = role, Department = department, Password = password, FullName = fullName, Email = email });
        await EnsureSuccessOrThrowAsync(response, "Failed to create user.");
    }

    public async Task DeleteUserAsync(string userId)
    {
        var response = await _http.DeleteAsync($"/api/users/{userId}");
        await EnsureSuccessOrThrowAsync(response, "Failed to delete user.");
    }

    public async Task ResetUserPasswordAsync(string userId, string newPassword)
    {
        var response = await _http.PostAsJsonAsync($"/api/users/{userId}/reset-password", new { NewPassword = newPassword });
        await EnsureSuccessOrThrowAsync(response, "Failed to reset password.");
    }

    public async Task UpdateUserAsync(string userId, string fullName, string email, string role, string department)
    {
        var response = await _http.PutAsJsonAsync($"/api/users/{userId}", new { FullName = fullName, Email = email, Role = role, Department = department });
        await EnsureSuccessOrThrowAsync(response, "Failed to update user.");
    }

    // Entra access management
    public async Task<EntraAccessUserPage> ListEntraAccessUsersAsync(
        string? search = null,
        string? organizationId = null,
        string? status = null,
        string? cursor = null,
        int limit = 25)
    {
        var query = new List<string> { $"limit={limit}" };
        AddQueryValue(query, "search", search);
        AddQueryValue(query, "organizationId", organizationId);
        AddQueryValue(query, "status", status);
        AddQueryValue(query, "cursor", cursor);

        var response = await _http.GetAsync($"/api/access-management/users?{string.Join("&", query)}");
        return await ReadRequiredResponseAsync<EntraAccessUserPage>(response, "Failed to load Entra access profiles.");
    }

    public async Task<EntraAccessUser> GetEntraAccessUserAsync(string objectId)
    {
        var response = await _http.GetAsync($"/api/access-management/users/{Uri.EscapeDataString(objectId)}");
        return await ReadRequiredResponseAsync<EntraAccessUser>(response, "Failed to load the Entra access profile.");
    }

    public async Task<EntraAccessUser> PutEntraOrganizationAccessAsync(
        string objectId,
        string organizationId,
        PutEntraOrganizationAccessRequest request)
    {
        var response = await _http.PutAsJsonAsync(
            $"/api/access-management/users/{Uri.EscapeDataString(objectId)}/organizations/{Uri.EscapeDataString(organizationId)}",
            request,
            JsonOptions);
        return await ReadRequiredResponseAsync<EntraAccessUser>(response, "Failed to update organization access.");
    }

    public async Task<EntraAccessUser> UpdateEntraAccessUserAsync(
        string objectId,
        UpdateEntraAccessUserRequest request)
    {
        var response = await _http.PatchAsJsonAsync(
            $"/api/access-management/users/{Uri.EscapeDataString(objectId)}",
            request,
            JsonOptions);
        return await ReadRequiredResponseAsync<EntraAccessUser>(response, "Failed to update the Entra identity.");
    }

    public async Task<EntraAccessUser> RevokeEntraRoleAssignmentAsync(
        string objectId,
        string organizationId,
        string assignmentId,
        int expectedVersion)
    {
        var response = await _http.DeleteAsync(
            $"/api/access-management/users/{Uri.EscapeDataString(objectId)}/organizations/{Uri.EscapeDataString(organizationId)}/role-assignments/{Uri.EscapeDataString(assignmentId)}?expectedVersion={expectedVersion}");
        return await ReadRequiredResponseAsync<EntraAccessUser>(response, "Failed to revoke the delegated role.");
    }

    // Organization administration
    public async Task<IReadOnlyList<OrganizationAdministrationOrganization>> ListOrganizationsAsync()
    {
        var response = await _http.GetAsync("/api/organizations");
        return await ReadRequiredResponseAsync<IReadOnlyList<OrganizationAdministrationOrganization>>(
            response, "Failed to load organizations.");
    }

    public async Task<OrganizationAdministrationOrganization> CreateOrganizationAsync(
        CreateOrganizationRequest request)
    {
        var response = await _http.PostAsJsonAsync("/api/organizations", request, JsonOptions);
        return await ReadRequiredResponseAsync<OrganizationAdministrationOrganization>(
            response, "Failed to create the organization.");
    }

    public async Task<OrganizationAdministrationDepartment> CreateDepartmentAsync(
        string organizationId,
        CreateDepartmentRequest request)
    {
        var response = await _http.PostAsJsonAsync(
            $"/api/organizations/{Uri.EscapeDataString(organizationId)}/departments",
            request,
            JsonOptions);
        return await ReadRequiredResponseAsync<OrganizationAdministrationDepartment>(
            response, "Failed to create the department.");
    }

    public async Task<OrganizationAdministrationDepartment> UpdateDepartmentAsync(
        string organizationId,
        string departmentId,
        UpdateDepartmentRequest request)
    {
        var response = await _http.PatchAsJsonAsync(
            $"/api/organizations/{Uri.EscapeDataString(organizationId)}/departments/{Uri.EscapeDataString(departmentId)}",
            request,
            JsonOptions);
        return await ReadRequiredResponseAsync<OrganizationAdministrationDepartment>(
            response, "Failed to update the department.");
    }

    public async Task<OrganizationAdministrationMembership> RegisterOrganizationMembershipAsync(
        string organizationId,
        RegisterOrganizationMembershipRequest request)
    {
        var response = await _http.PostAsJsonAsync(
            $"/api/organizations/{Uri.EscapeDataString(organizationId)}/memberships",
            request,
            JsonOptions);
        return await ReadRequiredResponseAsync<OrganizationAdministrationMembership>(
            response, "Failed to update organization membership.");
    }

    public async Task<OrganizationAdministrationRoleAssignment> GrantOrganizationRoleAsync(
        string organizationId,
        GrantOrganizationRoleRequest request)
    {
        var response = await _http.PostAsJsonAsync(
            $"/api/organizations/{Uri.EscapeDataString(organizationId)}/role-assignments",
            request,
            JsonOptions);
        return await ReadRequiredResponseAsync<OrganizationAdministrationRoleAssignment>(
            response, "Failed to grant the delegated role.");
    }

    public async Task RevokeOrganizationRoleAsync(string organizationId, string assignmentId)
    {
        var response = await _http.DeleteAsync(
            $"/api/organizations/{Uri.EscapeDataString(organizationId)}/role-assignments/{Uri.EscapeDataString(assignmentId)}");
        await EnsureSuccessOrThrowAsync(response, "Failed to revoke the delegated role.");
    }

    private static void AddQueryValue(List<string> query, string name, string? value)
    {
        if (!string.IsNullOrWhiteSpace(value))
            query.Add($"{name}={Uri.EscapeDataString(value)}");
    }

    private async Task<T> ReadRequiredResponseAsync<T>(
        HttpResponseMessage response,
        string fallbackMessage)
    {
        await EnsureSuccessOrThrowAsync(response, fallbackMessage);
        var result = await response.Content.ReadFromJsonAsync<T>(JsonOptions);
        if (result is not null)
            return result;

        var correlationId = response.Headers.TryGetValues("X-Correlation-ID", out var values)
            ? values.FirstOrDefault()
            : null;
        throw new ApiException("The server returned an empty response.", (int)response.StatusCode, correlationId: correlationId);
    }

    // Password Reset Requests
    public async Task<List<ResetRequestDto>> GetResetRequestsAsync()
        => await _http.GetFromJsonAsync<List<ResetRequestDto>>("/api/users/reset-requests") ?? new();

    public async Task<bool> SubmitResetRequestAsync(string reason)
    {
        var response = await _http.PostAsJsonAsync("/api/users/reset-requests", new { Reason = reason });
        return response.IsSuccessStatusCode;
    }

    public async Task ResolveResetRequestAsync(string requestId, string action, string? newPassword = null)
    {
        var response = await _http.PutAsJsonAsync($"/api/users/reset-requests/{requestId}", new { Action = action, NewPassword = newPassword });
        await EnsureSuccessOrThrowAsync(response, "Failed to resolve reset request.");
    }

    // Jobs
    public async Task<List<JobSummaryDto>> GetJobsAsync()
        => await _http.GetFromJsonAsync<List<JobSummaryDto>>("/api/jobs", JsonOptions) ?? new();

    public async Task<JobDto?> GetJobAsync(string jobId)
        => await _http.GetFromJsonAsync<JobDto>($"/api/jobs/{jobId}");

    public async Task<bool> CreateJobAsync(CreateJobDto job)
    {
        var response = await _http.PostAsJsonAsync("/api/jobs", job);
        await EnsureSuccessOrThrowAsync(response, "Failed to create job.");
        return true;
    }

    public async Task UpdateJobConfigAsync(string jobId, UpdateConfigDto config)
    {
        var response = await _http.PutAsJsonAsync($"/api/jobs/{jobId}/config", config);
        await EnsureSuccessOrThrowAsync(response, "Failed to update job configuration.");
    }

    public async Task<RubricEnvelopeDto?> PreviewLegacyRubricConversionAsync(string jobId, string expectedConfigVersionId)
    {
        var response = await _http.PostAsJsonAsync($"/api/jobs/{jobId}/rubric/convert", new
        {
            mode = "preview",
            expectedConfigVersionId
        });
        await EnsureSuccessOrThrowAsync(response, "Failed to preview legacy rubric conversion.");
        return await response.Content.ReadFromJsonAsync<RubricEnvelopeDto>();
    }

    public async Task ConfirmLegacyRubricConversionAsync(string jobId, string expectedConfigVersionId, RubricEnvelopeDto reviewedRubric)
    {
        var response = await _http.PostAsJsonAsync($"/api/jobs/{jobId}/rubric/convert", new
        {
            mode = "confirm",
            expectedConfigVersionId,
            reviewedRubric
        });
        await EnsureSuccessOrThrowAsync(response, "Failed to convert the legacy rubric.");
    }

    public async Task<ProcessJobResponse> ProcessJobAsync(string jobId)
    {
        var response = await _http.PostAsync($"/api/jobs/{jobId}/process", null);
        if (!response.IsSuccessStatusCode)
        {
            var errorBody = await response.Content.ReadAsStringAsync();
            return new ProcessJobResponse(0, 0, [$"HTTP {(int)response.StatusCode}: {errorBody}"]);
        }
        var result = await response.Content.ReadFromJsonAsync<ProcessJobResponse>();
        return result ?? new ProcessJobResponse(0, 0, ["Empty response from server"]);
    }

    public async Task<ReAggregateResponse> ReAggregateJobAsync(string jobId)
    {
        var response = await _http.PostAsync($"/api/jobs/{jobId}/reaggregate", null);
        if (!response.IsSuccessStatusCode)
        {
            var errorBody = await response.Content.ReadAsStringAsync();
            return new ReAggregateResponse(0, 0, $"HTTP {(int)response.StatusCode}: {errorBody}");
        }
        return await response.Content.ReadFromJsonAsync<ReAggregateResponse>() ?? new(0, 0, null);
    }

    public async Task<bool> DeleteJobAsync(string jobId)
    {
        var response = await _http.DeleteAsync($"/api/jobs/{jobId}");
        return response.IsSuccessStatusCode;
    }

    public async Task<ExtractionResultDto?> ExtractJobSpecAsync(string fileName, string content, string mimeType)
    {
        var response = await _http.PostAsJsonAsync("/api/jobs/extract-spec", new { FileName = fileName, Content = content, MimeType = mimeType });
        if (!response.IsSuccessStatusCode)
        {
            var errorBody = await response.Content.ReadAsStringAsync();
            throw new HttpRequestException($"Extraction failed ({(int)response.StatusCode}): {errorBody}");
        }
        return await response.Content.ReadFromJsonAsync<ExtractionResultDto>();
    }

    public async Task<RubricEnvelopeDto?> ExtractRubricAsync(string fileName, string content, string mimeType)
    {
        var response = await _http.PostAsJsonAsync("/api/jobs/extract-rubric", new { FileName = fileName, Content = content, MimeType = mimeType });
        if (!response.IsSuccessStatusCode)
        {
            var errorBody = await response.Content.ReadAsStringAsync();
            throw new HttpRequestException($"Rubric extraction failed ({(int)response.StatusCode}): {errorBody}");
        }
        return await response.Content.ReadFromJsonAsync<RubricEnvelopeDto>();
    }

    public async Task<JobConfigDto?> GetJobConfigAsync(string jobId)
    {
        try { return await _http.GetFromJsonAsync<JobConfigDto>($"/api/jobs/{jobId}/config"); }
        catch { return null; }
    }

    public async Task<List<ExtractionInstructionVersionDto>> GetExtractionInstructionsAsync()
        => await _http.GetFromJsonAsync<List<ExtractionInstructionVersionDto>>("/api/admin/extraction-instructions", JsonOptions) ?? new();

    public async Task<ReasoningModelsResponseDto> GetReasoningModelsAsync()
    {
        var response = await _http.GetAsync("/api/reasoning-models");
        return await ReadRequiredResponseAsync<ReasoningModelsResponseDto>(
            response,
            "Failed to load supported reasoning models.");
    }

    public async Task<ExtractionInstructionVersionDetailDto?> GetExtractionInstructionAsync(string versionId)
        => await _http.GetFromJsonAsync<ExtractionInstructionVersionDetailDto>($"/api/admin/extraction-instructions/{versionId}", JsonOptions);

    public async Task<ExtractionInstructionVersionDto?> CreateExtractionInstructionDraftAsync(
        string instructionText,
        string? changeNote,
        string modelId,
        string reasoningLevel)
    {
        var response = await _http.PostAsJsonAsync(
            "/api/admin/extraction-instructions",
            new { instructionText, changeNote, modelId, reasoningLevel });
        await EnsureSuccessOrThrowAsync(response, "Failed to create extraction instruction draft.");
        return await response.Content.ReadFromJsonAsync<ExtractionInstructionVersionDto>(JsonOptions);
    }

    public async Task<JsonElement?> ValidateExtractionInstructionAsync(string versionId, string fileName, string content, string mimeType)
    {
        var response = await _http.PostAsJsonAsync($"/api/admin/extraction-instructions/{versionId}/validate", new { fileName, content, mimeType });
        await EnsureSuccessOrThrowAsync(response, "Failed to validate extraction instruction.");
        return await response.Content.ReadFromJsonAsync<JsonElement>(JsonOptions);
    }

    public async Task<ExtractionInstructionVersionDto?> ActivateExtractionInstructionAsync(string versionId, int expectedConcurrencyVersion)
    {
        var response = await _http.PostAsJsonAsync($"/api/admin/extraction-instructions/{versionId}/activate", new { expectedConcurrencyVersion });
        await EnsureSuccessOrThrowAsync(response, "Failed to activate extraction instruction.");
        return await response.Content.ReadFromJsonAsync<ExtractionInstructionVersionDto>(JsonOptions);
    }

    // Applications
    public async Task<List<ApplicationDto>> GetApplicationsAsync(string jobId, string? list = null, string? applicantName = null,
        CancellationToken cancellationToken = default)
    {
        var queryParts = new List<string>();
        if (!string.IsNullOrWhiteSpace(list))
            queryParts.Add($"list={Uri.EscapeDataString(list)}");
        if (!string.IsNullOrWhiteSpace(applicantName))
            queryParts.Add($"applicantName={Uri.EscapeDataString(applicantName)}");

        var requestUri = queryParts.Count == 0
            ? $"/api/jobs/{jobId}/applications"
            : $"/api/jobs/{jobId}/applications?{string.Join("&", queryParts)}";

        using var response = await _http.GetAsync(requestUri, cancellationToken);
        await EnsureSuccessOrThrowAsync(response, "Failed to load job applications.");
        return await response.Content.ReadFromJsonAsync<List<ApplicationDto>>(cancellationToken) ?? new();
    }

    public async Task<JobApplicationCountsDto> GetJobApplicationCountsAsync(string jobId, CancellationToken cancellationToken = default)
    {
        using var response = await _http.GetAsync(
            $"/api/jobs/{jobId}/applications/summary", cancellationToken);
        if (response.StatusCode == System.Net.HttpStatusCode.NotFound)
        {
            var applications = await GetApplicationsAsync(jobId, cancellationToken: cancellationToken);
            return new(
                applications.Count,
                applications.Count(application =>
                    application.Status is "Queued" or "Extracting" or "Scoring" or "Aggregating"),
                applications.Count(application => application.Status == "Uploading"),
                applications.Count(application =>
                    application.FinalScore is >= 85),
                applications.Count(application =>
                    application.FinalScore is >= 70),
                applications.Count(application =>
                    application.FinalDecision == "Excluded"),
                applications.Count(application =>
                    application.Status == "NeedsManualReview"
                    || application.FinalDecision == "NeedsManualReview"),
                applications.Count(application => application.Status == "Queued"),
                applications.Count(application => application.Status == "Scoring"),
                applications.Count(application =>
                    application.Status is "Completed" or "NeedsManualReview"),
                applications.Count(application =>
                    application.Status is "Failed" or "ScoringFailed" or "ExtractionFailed"));
        }
        await EnsureSuccessOrThrowAsync(response, "Failed to load job application totals.");
        return await response.Content.ReadFromJsonAsync<JobApplicationCountsDto>(cancellationToken)
            ?? throw new JsonException("The job application totals response was empty.");
    }

    public async Task<ApplicationDto?> GetApplicationAsync(string applicationId)
        => await _http.GetFromJsonAsync<ApplicationDto>($"/api/applications/{applicationId}");

    public async Task<int?> UploadApplicationsAsync(
        string jobId,
        MultipartFormDataContent content,
        bool allowDuplicates = false)
    {
        var response = await _http.PostAsync(
            $"/api/jobs/{jobId}/applications/upload?allowDuplicates={allowDuplicates.ToString().ToLowerInvariant()}",
            content);
        if (!response.IsSuccessStatusCode)
            return null;

        var result = await response.Content.ReadFromJsonAsync<JsonElement>();
        return result.ValueKind == JsonValueKind.Array ? result.GetArrayLength() : 0;
    }

    public async Task<UploadSessionDetailDto> CreateUploadSessionAsync(
        string jobId,
        CreateUploadSessionRequest request,
        string correlationId,
        CancellationToken cancellationToken = default)
    {
        using var message = new HttpRequestMessage(
            HttpMethod.Post, $"/api/jobs/{jobId}/upload-sessions")
        {
            Content = JsonContent.Create(request),
        };
        message.Headers.TryAddWithoutValidation("X-Correlation-ID", correlationId);
        using var response = await _http.SendAsync(message, cancellationToken);
        await EnsureSuccessOrThrowAsync(response, "Failed to create the upload session.");
        return await response.Content.ReadFromJsonAsync<UploadSessionDetailDto>(
            JsonOptions, cancellationToken)
            ?? throw new JsonException("The upload session response was empty.");
    }

    public async Task<UploadItemDto> UploadItemContentAsync(
        string sessionId,
        UploadItemDto item,
        Stream content,
        CancellationToken cancellationToken = default)
    {
        using var form = new MultipartFormDataContent();
        using var streamContent = new StreamContent(content);
        streamContent.Headers.ContentType =
            new System.Net.Http.Headers.MediaTypeHeaderValue(item.MimeType);
        form.Add(streamContent, "file", item.FileName);
        using var message = new HttpRequestMessage(
            HttpMethod.Post, $"/api/upload-sessions/{sessionId}/items/{item.Id}/content")
        {
            Content = form,
        };
        message.Headers.TryAddWithoutValidation("Idempotency-Key", item.OccurrenceKey.ToString());
        using var response = await _http.SendAsync(message, cancellationToken);
        if (!response.IsSuccessStatusCode)
            throw new HttpRequestException(
                $"Upload attempt failed with HTTP {(int)response.StatusCode}.",
                null,
                response.StatusCode);
        return await response.Content.ReadFromJsonAsync<UploadItemDto>(
            JsonOptions, cancellationToken)
            ?? throw new JsonException("The upload item response was empty.");
    }

    public async Task<IReadOnlyList<UploadSessionSummaryDto>> ListUploadSessionsAsync(
        string? jobId = null,
        bool includeTerminal = true,
        CancellationToken cancellationToken = default)
    {
        var uri = $"/api/upload-sessions?includeTerminal={includeTerminal.ToString().ToLowerInvariant()}";
        if (!string.IsNullOrWhiteSpace(jobId))
            uri += $"&jobId={Uri.EscapeDataString(jobId)}";
        return await _http.GetFromJsonAsync<List<UploadSessionSummaryDto>>(uri, JsonOptions, cancellationToken)
            ?? [];
    }

    public async Task<UploadSessionDetailDto?> GetUploadSessionAsync(
        string sessionId,
        CancellationToken cancellationToken = default) =>
        await _http.GetFromJsonAsync<UploadSessionDetailDto>(
            $"/api/upload-sessions/{sessionId}", JsonOptions, cancellationToken);

    public async Task<UploadItemDto> UpdateUploadItemStatusAsync(
        string sessionId,
        string itemId,
        UpdateUploadItemStatusRequest request,
        CancellationToken cancellationToken = default)
    {
        using var message = new HttpRequestMessage(
            HttpMethod.Patch, $"/api/upload-sessions/{sessionId}/items/{itemId}/status")
        {
            Content = JsonContent.Create(request),
        };
        using var response = await _http.SendAsync(message, cancellationToken);
        await EnsureSuccessOrThrowAsync(response, "Failed to update upload item status.");
        return await response.Content.ReadFromJsonAsync<UploadItemDto>(JsonOptions, cancellationToken)
            ?? throw new JsonException("The upload item response was empty.");
    }

    public async Task<UploadSessionSummaryDto> HeartbeatUploadSessionAsync(
        string sessionId,
        int expectedConcurrencyVersion,
        CancellationToken cancellationToken = default)
    {
        using var response = await _http.PostAsJsonAsync(
            $"/api/upload-sessions/{sessionId}/heartbeat",
            new { expectedConcurrencyVersion },
            cancellationToken);
        await EnsureSuccessOrThrowAsync(response, "Failed to renew the upload session.");
        return await response.Content.ReadFromJsonAsync<UploadSessionSummaryDto>(
            JsonOptions, cancellationToken)
            ?? throw new JsonException("The upload session response was empty.");
    }

    public async Task<PollingSettingsDto> GetPollingSettingsAsync(CancellationToken cancellationToken = default)
    {
        using var response = await _http.GetAsync("/api/system-configuration/polling", cancellationToken);
        await EnsureSuccessOrThrowAsync(response, "Failed to load refresh settings.");
        var settings = await response.Content.ReadFromJsonAsync<PollingSettingsDto>(JsonOptions, cancellationToken)
            ?? throw new JsonException("The refresh settings response was empty.");
        if (settings.ThroughputRefreshIntervalSeconds is < 1 or > 4_294_967
            || settings.StatusPollingIntervalSeconds is < 1 or > 4_294_967)
            throw new JsonException("Refresh intervals must be positive whole seconds within the supported timer range.");
        return settings;
    }

    public async Task<UploadSettingsDto> GetUploadSettingsAsync(
        CancellationToken cancellationToken = default)
    {
        using var response = await _http.GetAsync("/api/admin/upload-settings", cancellationToken);
        await EnsureSuccessOrThrowAsync(response, "Failed to load upload settings.");
        return await response.Content.ReadFromJsonAsync<UploadSettingsDto>(JsonOptions, cancellationToken)
            ?? throw new JsonException("The upload settings response was empty.");
    }

    public async Task<UploadSettingsDto> UpdateUploadSettingsAsync(
        UpdateUploadSettingsRequest request,
        CancellationToken cancellationToken = default)
    {
        using var response = await _http.PutAsJsonAsync(
            "/api/admin/upload-settings", request, cancellationToken);
        await EnsureSuccessOrThrowAsync(response, "Failed to save upload settings.");
        return await response.Content.ReadFromJsonAsync<UploadSettingsDto>(JsonOptions, cancellationToken)
            ?? throw new JsonException("The upload settings response was empty.");
    }

    // Bulk scoring from SharePoint / OneDrive (contracts/openapi.yaml)
    public Task<BulkCapabilitiesDto> GetBulkScoringCapabilitiesAsync(CancellationToken cancellationToken = default) =>
        SendBulkAsync<BulkCapabilitiesDto>(
            () => _http.GetAsync("/api/bulk-scoring-requests/capabilities", cancellationToken),
            "Failed to load bulk scoring capabilities.", cancellationToken);

    public Task<BulkSettingsDto> GetBulkScoringSettingsAsync(CancellationToken cancellationToken = default) =>
        SendBulkAsync<BulkSettingsDto>(
            () => _http.GetAsync("/api/bulk-scoring-settings", cancellationToken),
            "Failed to load bulk scoring settings.", cancellationToken);

    public Task<BulkSettingsDto> UpdateBulkScoringSettingsAsync(
        UpdateBulkSettingsRequest request, CancellationToken cancellationToken = default) =>
        SendBulkAsync<BulkSettingsDto>(
            () => _http.PutAsJsonAsync("/api/bulk-scoring-settings", request, cancellationToken),
            "Failed to save bulk scoring settings.", cancellationToken);

    public Task<BulkPreviewResponseDto> PreviewBulkScoringRequestAsync(
        string jobId, string folderUrl, CancellationToken cancellationToken = default) =>
        SendBulkAsync<BulkPreviewResponseDto>(
            () => _http.PostAsJsonAsync(
                $"/api/jobs/{Uri.EscapeDataString(jobId)}/bulk-scoring-requests/preview",
                new BulkPreviewRequest(folderUrl), cancellationToken),
            "Failed to preview the folder.", cancellationToken);

    public Task<BeginSourceConnectionResponseDto> BeginSourceConnectionAsync(
        string jobId,
        string folderUrl,
        string? retryOfRequestId = null,
        CancellationToken cancellationToken = default) =>
        SendBulkAsync<BeginSourceConnectionResponseDto>(
            () => SendBulkMutationAsync(
                HttpMethod.Post,
                $"/api/jobs/{Uri.EscapeDataString(jobId)}/source-connections",
                JsonContent.Create(new BeginSourceConnectionRequest(folderUrl, retryOfRequestId)),
                cancellationToken),
            "Failed to start the source connection.", cancellationToken);

    public Task<SourceConnectionStatusDto> GetSourceConnectionAsync(
        string connectionId, CancellationToken cancellationToken = default) =>
        SendBulkAsync<SourceConnectionStatusDto>(
            () => _http.GetAsync(
                $"/api/source-connections/{Uri.EscapeDataString(connectionId)}", cancellationToken),
            "Failed to resume the source connection.", cancellationToken);

    public Task<SourceConnectionPreviewDto> PreviewSourceConnectionAsync(
        string connectionId, CancellationToken cancellationToken = default) =>
        SendBulkAsync<SourceConnectionPreviewDto>(
            () => SendBulkMutationAsync(
                HttpMethod.Post,
                $"/api/source-connections/{Uri.EscapeDataString(connectionId)}/preview", null, cancellationToken),
            "Failed to preview the connected folder.", cancellationToken);

    public Task<BulkDraftItemPageDto> GetBulkScoringDraftItemsAsync(
        string requestId,
        string? reviewCursor = null,
        int pageSize = 100,
        CancellationToken cancellationToken = default)
    {
        var url =
            $"/api/bulk-scoring-requests/{Uri.EscapeDataString(requestId)}/draft-items?pageSize={pageSize}";
        if (!string.IsNullOrWhiteSpace(reviewCursor))
            url += $"&reviewCursor={Uri.EscapeDataString(reviewCursor)}";

        return SendBulkAsync<BulkDraftItemPageDto>(
            () => _http.GetAsync(url, cancellationToken),
            "Failed to load the frozen review.", cancellationToken);
    }

    public Task<SourceConnectionPreviewDto> DiscoverMoreSourceItemsAsync(
        string requestId, CancellationToken cancellationToken = default) =>
        SendBulkAsync<SourceConnectionPreviewDto>(
            () => SendBulkMutationAsync(
                HttpMethod.Post,
                $"/api/bulk-scoring-requests/{Uri.EscapeDataString(requestId)}/discover-more",
                null,
                cancellationToken),
            "Failed to discover more files.", cancellationToken);

    public Task<BulkDiscoveryStepDto> DiscoverMoreBulkScoringRequestAsync(
        string requestId, CancellationToken cancellationToken = default) =>
        SendBulkAsync<BulkDiscoveryStepDto>(
            () => SendBulkMutationAsync(
                HttpMethod.Post,
                $"/api/bulk-scoring-requests/{Uri.EscapeDataString(requestId)}/discover-more", null, cancellationToken),
            "Failed to discover more files.", cancellationToken);

    public Task<BulkRequestDetailDto> ConfirmBulkScoringRequestAsync(
        string requestId, bool convertToRasterPdf, bool allowDuplicates, CancellationToken cancellationToken = default) =>
        SendBulkAsync<BulkRequestDetailDto>(
            () => SendBulkMutationAsync(
                HttpMethod.Post,
                $"/api/bulk-scoring-requests/{Uri.EscapeDataString(requestId)}/confirm",
                JsonContent.Create(new BulkConfirmRequest(convertToRasterPdf, allowDuplicates)), cancellationToken),
            "Failed to start bulk scoring.", cancellationToken);

    public Task<BulkRequestDetailDto> ConfirmBulkScoringRequestAsync(
        string requestId,
        bool convertToRasterPdf,
        bool allowDuplicates,
        int expectedConcurrencyVersion,
        CancellationToken cancellationToken = default) =>
        SendBulkAsync<BulkRequestDetailDto>(
            () => SendBulkMutationAsync(
                HttpMethod.Post,
                $"/api/bulk-scoring-requests/{Uri.EscapeDataString(requestId)}/confirm",
                JsonContent.Create(new BulkConfirmWithVersionRequest(
                    convertToRasterPdf,
                    allowDuplicates,
                    expectedConcurrencyVersion)),
                cancellationToken),
            "Failed to start bulk scoring.", cancellationToken);

    public Task<BulkRequestDetailDto> GetBulkScoringRequestAsync(
        string requestId, CancellationToken cancellationToken = default) =>
        SendBulkAsync<BulkRequestDetailDto>(
            () => _http.GetAsync($"/api/bulk-scoring-requests/{Uri.EscapeDataString(requestId)}", cancellationToken),
            "Failed to load the bulk scoring request.", cancellationToken);

    public Task<BulkItemPageDto> GetBulkScoringRequestItemsAsync(
        string requestId, int page = 1, int pageSize = 50, string? status = null, string? query = null,
        CancellationToken cancellationToken = default)
    {
        var url = $"/api/bulk-scoring-requests/{Uri.EscapeDataString(requestId)}/items?page={page}&pageSize={pageSize}";
        if (!string.IsNullOrWhiteSpace(status)) url += $"&status={Uri.EscapeDataString(status)}";
        if (!string.IsNullOrWhiteSpace(query)) url += $"&q={Uri.EscapeDataString(query)}";
        return SendBulkAsync<BulkItemPageDto>(
            () => _http.GetAsync(url, cancellationToken), "Failed to load the files.", cancellationToken);
    }

    public Task<BulkRequestPageDto> ListBulkScoringRequestsAsync(
        string jobId, int page = 1, int pageSize = 20, CancellationToken cancellationToken = default) =>
        SendBulkAsync<BulkRequestPageDto>(
            () => _http.GetAsync(
                $"/api/jobs/{Uri.EscapeDataString(jobId)}/bulk-scoring-requests?page={page}&pageSize={pageSize}", cancellationToken),
            "Failed to load the bulk scoring requests.", cancellationToken);

    public async Task<List<BulkRequestSummaryDto>> GetBulkScoringNotificationsAsync(
        CancellationToken cancellationToken = default)
    {
        var notifications = await GetBulkScoringTerminalNotificationsAsync(cancellationToken);
        return notifications.Select(notification => new BulkRequestSummaryDto(
            notification.RequestId,
            string.Empty,
            "completed",
            notification.Outcome,
            string.Empty,
            string.Empty,
            string.Empty,
            string.Empty,
            notification.TerminalAt,
            notification.TerminalAt,
            false,
            false,
            false,
            null,
            false,
            new BulkCountsDto(
                notification.Counts.Completed
                    + notification.Counts.Failed
                    + notification.Counts.Skipped
                    + notification.Counts.Cancelled,
                0,
                0,
                0,
                0,
                0,
                0,
                notification.Counts.Completed,
                notification.Counts.Failed,
                notification.Counts.Skipped,
                notification.Counts.Cancelled),
            0,
            "not_applicable",
            RecipientActorId: notification.RecipientActorId,
            RequestDetailPath: notification.RequestDetailPath)).ToList();
    }

    public Task<IReadOnlyList<BulkTerminalNotificationDto>> GetBulkScoringTerminalNotificationsAsync(
        CancellationToken cancellationToken = default) =>
        SendBulkAsync<IReadOnlyList<BulkTerminalNotificationDto>>(
            () => _http.GetAsync("/api/bulk-scoring-requests/notifications", cancellationToken),
            "Failed to load notifications.", cancellationToken);

    public async Task AcknowledgeBulkScoringRequestAsync(string requestId, CancellationToken cancellationToken = default)
    {
        using var response = await SendBulkMutationAsync(
            HttpMethod.Post,
            $"/api/bulk-scoring-requests/{Uri.EscapeDataString(requestId)}/acknowledge", null, cancellationToken);
        await EnsureSuccessOrThrowAsync(response, "Failed to dismiss the notification.");
    }

    public Task<BulkRequestDetailDto> CancelBulkScoringRequestAsync(
        string requestId, int expectedConcurrencyVersion, CancellationToken cancellationToken = default) =>
        SendBulkAsync<BulkRequestDetailDto>(
            () => SendBulkMutationAsync(
                HttpMethod.Post,
                $"/api/bulk-scoring-requests/{Uri.EscapeDataString(requestId)}/cancel",
                JsonContent.Create(new CancelBulkRequest(expectedConcurrencyVersion)), cancellationToken),
            "Failed to cancel the request.", cancellationToken);

    public Task<BulkRequestDetailDto> RetryFailedBulkScoringRequestItemsAsync(
        string requestId,
        string? connectionId = null,
        CancellationToken cancellationToken = default) =>
        SendBulkAsync<BulkRequestDetailDto>(
            () => SendBulkMutationAsync(
                HttpMethod.Post,
                $"/api/bulk-scoring-requests/{Uri.EscapeDataString(requestId)}/retry-failed",
                connectionId is null ? null : JsonContent.Create(new { connectionId }),
                cancellationToken),
            "Failed to retry the files.", cancellationToken);

    public async Task<byte[]> DownloadBulkScoringOriginalAsync(
        string requestId, string itemId, CancellationToken cancellationToken = default)
    {
        using var response = await _http.GetAsync(
            $"/api/bulk-scoring-requests/{Uri.EscapeDataString(requestId)}/items/{Uri.EscapeDataString(itemId)}/original", cancellationToken);
        await EnsureSuccessOrThrowAsync(response, "Failed to download the original file.");
        return await response.Content.ReadAsByteArrayAsync(cancellationToken);
    }

    // Discarding a draft that already expired or was abandoned is not an error worth surfacing.
    public async Task AbandonBulkScoringRequestDraftAsync(string requestId, CancellationToken cancellationToken = default)
    {
        using var response = await SendBulkMutationAsync(
            HttpMethod.Delete,
            $"/api/bulk-scoring-requests/{Uri.EscapeDataString(requestId)}", null, cancellationToken);
        if (response.StatusCode is System.Net.HttpStatusCode.NotFound or System.Net.HttpStatusCode.Gone) return;
        await EnsureSuccessOrThrowAsync(response, "Failed to discard the preview.");
    }

    public async Task AbandonSourceConnectionAsync(
        string connectionId,
        CancellationToken cancellationToken = default)
    {
        using var response = await SendBulkMutationAsync(
            HttpMethod.Delete,
            $"/api/source-connections/{Uri.EscapeDataString(connectionId)}", null, cancellationToken);
        if (response.StatusCode is System.Net.HttpStatusCode.NotFound or System.Net.HttpStatusCode.Gone) return;
        await EnsureSuccessOrThrowAsync(response, "Failed to discard the source connection.");
    }

    private async Task<HttpResponseMessage> SendBulkMutationAsync(
        HttpMethod method,
        string requestUri,
        HttpContent? content,
        CancellationToken cancellationToken)
    {
        using var request = new HttpRequestMessage(method, requestUri) { Content = content };
        request.Options.Set(StaleTokenRetryHandler.RetryOnStaleToken, true);
        return await _http.SendAsync(request, cancellationToken);
    }

    private async Task<T> SendBulkAsync<T>(
        Func<Task<HttpResponseMessage>> send, string fallbackMessage, CancellationToken cancellationToken)
    {
        using var response = await send();
        await EnsureSuccessOrThrowAsync(response, fallbackMessage);
        return await response.Content.ReadFromJsonAsync<T>(JsonOptions, cancellationToken)
            ?? throw new JsonException("The server response was empty.");
    }

    // Scoring
    public async Task<List<ScoringRunDto>> GetScoringRunsAsync(string applicationId)
        => await _http.GetFromJsonAsync<List<ScoringRunDto>>($"/api/applications/{applicationId}/runs") ?? new();

    public async Task<ReparseScoringRunResultDto?> ReparseScoringRunAsync(string applicationId, string scoringRunId, string? rawJson = null)
    {
        var response = await _http.PostAsJsonAsync(
            $"/api/applications/{applicationId}/runs/{scoringRunId}/reparse",
            new { RawJson = rawJson });
        await EnsureSuccessOrThrowAsync(response, "Failed to re-parse scoring run.");
        return await response.Content.ReadFromJsonAsync<ReparseScoringRunResultDto>();
    }

    public async Task<AggregatedResultDto?> GetAggregatedResultAsync(string applicationId)
    {
        try { return await _http.GetFromJsonAsync<AggregatedResultDto>($"/api/applications/{applicationId}/result"); }
        catch { return null; }
    }

    public async Task<ExtractionDto?> GetExtractionAsync(string applicationId)
        => await _http.GetFromJsonAsync<ExtractionDto>($"/api/applications/{applicationId}/extraction");

    // Manual Review
    public async Task<ManualReviewDto?> GetManualReviewAsync(string applicationId)
    {
        try { return await _http.GetFromJsonAsync<ManualReviewDto>($"/api/applications/{applicationId}/manual-review"); }
        catch { return null; }
    }

    public async Task<bool> SaveManualReviewAsync(string applicationId, ManualReviewDto review)
    {
        var response = await _http.PostAsJsonAsync($"/api/applications/{applicationId}/manual-review", review);
        return response.IsSuccessStatusCode;
    }

    // Stats & DLQ
    public async Task<SystemStatsDto?> GetSystemStatsAsync(CancellationToken cancellationToken = default)
        => await _http.GetFromJsonAsync<SystemStatsDto>("/api/stats", cancellationToken);

    public async Task<ScoringThroughputDto> GetScoringThroughputAsync(CancellationToken cancellationToken = default)
    {
        using var response = await _http.GetAsync("/api/stats/scoring-throughput", cancellationToken);
        await EnsureSuccessOrThrowAsync(response, "Failed to load scoring throughput.");
        var result = await response.Content.ReadFromJsonAsync<ScoringThroughputDto>(
            new JsonSerializerOptions(JsonOptions) { RespectRequiredConstructorParameters = true },
            cancellationToken)
            ?? throw new JsonException("The scoring throughput response was empty.");

        if (result.AsOfUtc.Offset != TimeSpan.Zero
            || result.AsOfUtc < DateTimeOffset.MinValue.AddHours(24)
            || result.ScoredLastHour < 0
            || result.ScoredLast24Hours < 0
            || result.Hours is null
            || result.Hours.Count != 24)
        {
            throw new JsonException("The scoring throughput response must contain 24 rolling hourly buckets and non-negative counts.");
        }

        long total = 0;
        for (var index = 0; index < result.Hours.Count; index++)
        {
            var bucket = result.Hours[index];
            if (bucket is null
                || bucket.Count < 0
                || bucket.StartUtc.Offset != TimeSpan.Zero
                || bucket.EndUtc.Offset != TimeSpan.Zero
                || bucket.StartUtc != result.AsOfUtc.AddHours(index - 24)
                || bucket.EndUtc != result.AsOfUtc.AddHours(index - 23))
            {
                throw new JsonException("The scoring throughput buckets must cover the rolling last 24 hours in chronological order.");
            }

            total += bucket.Count;
        }

        if (total != result.ScoredLast24Hours || result.Hours[^1].Count != result.ScoredLastHour)
            throw new JsonException("The scoring throughput totals do not match the hourly buckets.");

        return result;
    }

    public async Task<List<RecruiterAnalyticsDto>> GetRecruiterAnalyticsAsync()
    {
        var response = await _http.GetAsync("/api/stats/recruiters");
        return await ReadRequiredResponseAsync<List<RecruiterAnalyticsDto>>(
            response, "Failed to load recruiter analytics.");
    }

    public async Task<List<DepartmentAnalyticsDto>> GetDepartmentAnalyticsAsync()
    {
        var response = await _http.GetAsync("/api/stats/departments");
        return await ReadRequiredResponseAsync<List<DepartmentAnalyticsDto>>(
            response, "Failed to load department analytics.");
    }

    public async Task<List<DlqItemDto>> GetDlqItemsAsync()
    {
        using var response = await _http.GetAsync("/api/dlq");
        await EnsureSuccessOrThrowAsync(response, "Failed to load failure queue.");
        return await response.Content.ReadFromJsonAsync<List<DlqItemDto>>() ?? new();
    }

    public async Task<bool> RetryDlqItemAsync(string itemId)
    {
        var response = await _http.PostAsync($"/api/dlq/{itemId}/retry", null);
        return response.IsSuccessStatusCode;
    }

    public async Task BulkRetryDlqAsync(List<string> ids)
    {
        var response = await _http.PostAsJsonAsync("/api/dlq/bulk-retry", new { Ids = ids });
        await EnsureSuccessOrThrowAsync(response, "Failed to retry selected DLQ items.");
    }

    public async Task BulkDeleteDlqAsync(List<string> ids)
    {
        var response = await _http.PostAsJsonAsync("/api/dlq/bulk-delete", new { Ids = ids });
        await EnsureSuccessOrThrowAsync(response, "Failed to delete selected DLQ items.");
    }

    public async Task<List<AuditEventDto>> GetAuditEventsAsync(string? entityType = null, string? eventType = null)
        => await _http.GetFromJsonAsync<List<AuditEventDto>>($"/api/audit?entityType={entityType}&eventType={eventType}") ?? new();

    // Scoring Prompts
    public async Task<List<ScoringPromptDto>> GetPromptsAsync(string jobId)
        => await _http.GetFromJsonAsync<List<ScoringPromptDto>>($"/api/jobs/{jobId}/prompts") ?? new();

    public async Task<ScoringPromptDto?> CreatePromptAsync(
        string jobId,
        string promptText,
        string source,
        string modelId,
        string reasoningLevel,
        string? generationMetadataJson = null)
    {
        var response = await _http.PostAsJsonAsync(
            $"/api/jobs/{jobId}/prompts",
            new CreatePromptRequest(
                promptText,
                source,
                generationMetadataJson,
                modelId,
                reasoningLevel));
        if (!response.IsSuccessStatusCode) return null;
        return await response.Content.ReadFromJsonAsync<ScoringPromptDto>();
    }

    public async Task<ScoringPromptDto?> EditPromptAsync(
        string jobId,
        string promptId,
        string promptText,
        string modelId,
        string reasoningLevel)
    {
        var response = await _http.PostAsJsonAsync(
            $"/api/jobs/{jobId}/prompts/{promptId}/edit",
            new { PromptText = promptText, ModelId = modelId, ReasoningLevel = reasoningLevel });
        if (!response.IsSuccessStatusCode) return null;
        return await response.Content.ReadFromJsonAsync<ScoringPromptDto>();
    }

    public async Task<ScoringPromptDto> ActivatePromptAsync(string jobId, string promptId)
    {
        using var request = new HttpRequestMessage(
            HttpMethod.Post,
            $"/api/jobs/{jobId}/prompts/{promptId}/activate");
        request.Options.Set(StaleTokenRetryHandler.RetryOnStaleToken, true);
        var response = await _http.SendAsync(request);
        return await ReadRequiredResponseAsync<ScoringPromptDto>(
            response,
            "Failed to activate the prompt.");
    }

    public async Task<bool> RatePromptAsync(string jobId, string promptId, int rating, string? comments = null)
    {
        var response = await _http.PostAsJsonAsync($"/api/jobs/{jobId}/prompts/{promptId}/rate", new { Rating = rating, Comments = comments });
        return response.IsSuccessStatusCode;
    }

    public async Task<ScoringPromptDto> UpdatePromptCommentAsync(
        string jobId,
        string promptId,
        string? comments)
    {
        var response = await _http.PostAsJsonAsync(
            $"/api/jobs/{jobId}/prompts/{promptId}/rate",
            new { Rating = (int?)null, Comments = comments });
        return await ReadRequiredResponseAsync<ScoringPromptDto>(
            response,
            "Failed to save the prompt comment.");
    }

    public async Task<GeneratePromptResult?> GeneratePromptAsync(
        string jobId,
        string modelId,
        string reasoningLevel)
    {
        var response = await _http.PostAsJsonAsync(
            $"/api/jobs/{jobId}/prompts/generate",
            new { ModelId = modelId, ReasoningLevel = reasoningLevel });
        await EnsureSuccessOrThrowAsync(response, "Failed to generate prompt.");

        var payload = await response.Content.ReadAsStringAsync();
        if (string.IsNullOrWhiteSpace(payload)) return null;

        var generated = JsonSerializer.Deserialize<GeneratePromptResult>(payload, JsonOptions);
        if (!string.IsNullOrWhiteSpace(generated?.PromptText))
            return generated;

        var fullPrompt = JsonSerializer.Deserialize<ScoringPromptDto>(payload, JsonOptions);
        if (!string.IsNullOrWhiteSpace(fullPrompt?.PromptText))
            return new GeneratePromptResult(fullPrompt.PromptText, fullPrompt.GenerationMetadataJson);

        throw new ApiException("Prompt generation succeeded but returned an unexpected payload.", (int)response.StatusCode);
    }

    public async Task<bool> ApprovePromptForProductionAsync(string jobId, string promptId)
    {
        var response = await _http.PostAsync($"/api/jobs/{jobId}/prompts/{promptId}/approve-production", null);
        await EnsureSuccessOrThrowAsync(response, "Failed to approve the prompt for production.");
        return true;
    }

    public async Task<bool> SetProductionPromptAsync(string jobId, string promptId)
    {
        var response = await _http.PostAsync($"/api/jobs/{jobId}/prompts/{promptId}/set-production", null);
        await EnsureSuccessOrThrowAsync(response, "Failed to set the production prompt.");
        return true;
    }

    public async Task<PromptProfileStatusDto> GetPromptProfileStatusAsync(
        string jobId, string promptId)
    {
        var response = await _http.GetAsync($"/api/jobs/{jobId}/prompts/{promptId}/profile");
        return await ReadRequiredResponseAsync<PromptProfileStatusDto>(
            response, "Failed to load the scoring profile status.");
    }

    public async Task<List<PromptGenerationInstructionDto>> GetPromptGenerationInstructionsAsync(
        string jobId)
        => await _http.GetFromJsonAsync<List<PromptGenerationInstructionDto>>(
            $"/api/jobs/{jobId}/prompt-generation-instructions") ?? new();

    public async Task<PromptGenerationInstructionDto> CreatePromptGenerationInstructionAsync(
        string jobId,
        string instructionText,
        string? changeNote,
        string modelId,
        string reasoningLevel)
    {
        var response = await _http.PostAsJsonAsync(
            $"/api/jobs/{jobId}/prompt-generation-instructions",
            new
            {
                InstructionText = instructionText,
                ChangeNote = changeNote,
                ModelId = modelId,
                ReasoningLevel = reasoningLevel
            });
        return await ReadRequiredResponseAsync<PromptGenerationInstructionDto>(
            response, "Failed to create the generation instruction.");
    }

    public async Task ActivatePromptGenerationInstructionAsync(
        string jobId, string instructionId)
    {
        var response = await _http.PostAsync(
            $"/api/jobs/{jobId}/prompt-generation-instructions/{instructionId}/activate",
            null);
        await EnsureSuccessOrThrowAsync(response, "Failed to activate the generation instruction.");
    }

    public async Task<List<PromptGenerationInstructionDto>> GetSystemPromptGenerationInstructionsAsync()
        => await _http.GetFromJsonAsync<List<PromptGenerationInstructionDto>>(
            "/api/admin/prompt-generation-instructions") ?? new();

    public async Task<PromptGenerationInstructionDto> CreateSystemPromptGenerationInstructionAsync(
        string instructionText,
        string? changeNote,
        string modelId,
        string reasoningLevel)
    {
        var response = await _http.PostAsJsonAsync(
            "/api/admin/prompt-generation-instructions",
            new
            {
                InstructionText = instructionText,
                ChangeNote = changeNote,
                ModelId = modelId,
                ReasoningLevel = reasoningLevel
            });
        return await ReadRequiredResponseAsync<PromptGenerationInstructionDto>(
            response, "Failed to create the system scoring generation instruction.");
    }

    public async Task ActivateSystemPromptGenerationInstructionAsync(string instructionId)
    {
        var response = await _http.PostAsync(
            $"/api/admin/prompt-generation-instructions/{instructionId}/activate",
            null);
        await EnsureSuccessOrThrowAsync(
            response, "Failed to activate the system scoring generation instruction.");
    }

    public async Task<PromptTestRunDto?> CreateTestRunAsync(string jobId, string promptId, object files)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/jobs/{jobId}/prompts/{promptId}/test-runs")
        {
            Content = JsonContent.Create(new { Files = files }),
        };
        request.Options.Set(StaleTokenRetryHandler.RetryOnStaleToken, true);
        using var response = await _http.SendAsync(request);
        await EnsureSuccessOrThrowAsync(response, "Failed to create prompt test run.");
        return await response.Content.ReadFromJsonAsync<PromptTestRunDto>();
    }

    public async Task<List<PromptTestRunDto>> GetTestRunsAsync(string jobId, string promptId)
        => await _http.GetFromJsonAsync<List<PromptTestRunDto>>($"/api/jobs/{jobId}/prompts/{promptId}/test-runs") ?? new();

    public async Task<PromptTestRunDto?> GetTestRunAsync(string jobId, string promptId, string testRunId)
        => await _http.GetFromJsonAsync<PromptTestRunDto>($"/api/jobs/{jobId}/prompts/{promptId}/test-runs/{testRunId}");

    public async Task<PromptTestRunDetailDto?> GetTestRunDetailAsync(string jobId, string promptId, string testRunId)
        => await _http.GetFromJsonAsync<PromptTestRunDetailDto>($"/api/jobs/{jobId}/prompts/{promptId}/test-runs/{testRunId}");

    public async Task<ReconcilePromptTestRunsResponseDto?> ReconcileTestRunsAsync(string jobId, string promptId)
    {
        var response = await _http.PostAsync($"/api/jobs/{jobId}/prompts/{promptId}/test-runs/reconcile", null);
        await EnsureSuccessOrThrowAsync(response, "Failed to reconcile prompt test runs.");
        return await response.Content.ReadFromJsonAsync<ReconcilePromptTestRunsResponseDto>();
    }

    public async Task<bool> ApproveTestRunAsync(string jobId, string promptId, string testRunId)
    {
        var response = await _http.PostAsJsonAsync($"/api/jobs/{jobId}/prompts/{promptId}/test-runs/{testRunId}/approve", new { ReviewNotes = (string?)null });
        await EnsureSuccessOrThrowAsync(response, "Failed to approve the test run.");
        return true;
    }

    public async Task<bool> RetryTestRunAsync(string jobId, string promptId, string testRunId)
    {
        var response = await _http.PostAsync($"/api/jobs/{jobId}/prompts/{promptId}/test-runs/{testRunId}/retry", null);
        return response.IsSuccessStatusCode;
    }

    public async Task RetestPromptAsync(string jobId, string promptId, string testRunId)
    {
        var response = await _http.PostAsync(
            $"/api/jobs/{jobId}/prompts/{promptId}/test-runs/{testRunId}/retest", null);
        await EnsureSuccessOrThrowAsync(response, "Failed to retest the prompt.");
    }

    public async Task<NavigationAuditResult> RecordNavigationAsync(
        NavigationAuditRequest request,
        CancellationToken cancellationToken = default)
    {
        var response = await _http.PostAsJsonAsync("/api/navigation/audit", new
        {
            action = request.Action.ToString().ToLowerInvariant(),
            correlationId = request.CorrelationId,
            requestedAt = request.RequestedAt,
        }, cancellationToken);
        await EnsureSuccessOrThrowAsync(response, "Navigation change could not be recorded.");

        var result = await response.Content.ReadFromJsonAsync<NavigationAuditResponse>(
            JsonOptions, cancellationToken);
        if (!Guid.TryParse(result?.CorrelationId, out var correlationId) || correlationId != request.CorrelationId)
            throw new InvalidOperationException("The navigation outcome did not match the request.");
        return new NavigationAuditResult(correlationId);
    }

    public async Task<List<DocumentDto>> GetDocumentsAsync(string applicationId)
    {
        try { return await _http.GetFromJsonAsync<List<DocumentDto>>($"/api/applications/{applicationId}/documents") ?? new(); }
        catch { return new(); }
    }
}

public sealed record NavigationAuditResponse(string? CorrelationId);

// DTOs
public sealed record PublicAuthConfiguration(
    string AuthMode,
    string? TenantId = null,
    string? ClientId = null,
    string? Authority = null,
    string? ApiScope = null,
    string ApiBaseAddress = "",
    string? ProviderError = null)
{
    public bool IsSimple => string.Equals(AuthMode, "simple", StringComparison.OrdinalIgnoreCase);
    public bool IsEntra => string.Equals(AuthMode, "entra", StringComparison.OrdinalIgnoreCase);
    public bool IsValid => ProviderError is null && (IsSimple || IsEntra);
    public string ApiOrigin => new Uri(ApiBaseAddress).GetLeftPart(UriPartial.Authority);
    public string ApiAuthorizationUrl => $"{ApiOrigin}/api";

    public PublicAuthConfiguration WithBaseAddress(string baseAddress) => this with { ApiBaseAddress = baseAddress };

    public PublicAuthConfiguration Validate()
    {
        if (IsSimple)
            return this;

        if (!IsEntra)
            return this with { ProviderError = $"Unsupported authentication mode '{AuthMode}'." };

        if (string.IsNullOrWhiteSpace(TenantId)
            || string.IsNullOrWhiteSpace(ClientId)
            || string.IsNullOrWhiteSpace(Authority)
            || string.IsNullOrWhiteSpace(ApiScope))
        {
            return this with { ProviderError = "Microsoft Entra authentication configuration is incomplete." };
        }

        return this;
    }

    public static PublicAuthConfiguration Simple(string baseAddress)
        => new("simple", ApiBaseAddress: baseAddress);

    public static PublicAuthConfiguration Failed(string baseAddress, string message)
        => new("unavailable", ApiBaseAddress: baseAddress, ProviderError: message);
}

public sealed record CurrentUserResult(
    UserInfo? User,
    int StatusCode,
    string? ErrorCode,
    string? Message,
    string? CorrelationId);

public sealed record AuthorizationContextResponse(
    string UserId,
    string TenantId,
    string ObjectId,
    string Username,
    string FullName,
    string? Email,
    string? GlobalRole,
    int AuthorizationVersion,
    IReadOnlyList<OrganizationMembershipResponse> Memberships,
    IReadOnlyList<ScopedAuthorizationResponse> Authorizations,
    DateTimeOffset TokenIssuedAt,
    DateTimeOffset RefreshRequiredAt,
    string AdministrationMode = "individual",
    int AuthorityVersion = 0,
    AdminEntitlementResponse? AdminEntitlement = null)
{
    public UserInfo ToUserInfo()
    {
        var primaryAuthorization = Authorizations
            .Where(authorization => authorization.Role != "admin")
            .OrderByDescending(authorization => GetRoleRank(authorization.Role))
            .FirstOrDefault();
        var role = GlobalRole ?? primaryAuthorization?.Role ?? "business_panel";
        var department = Memberships
            .Select(membership => membership.Departments.FirstOrDefault(candidate =>
                candidate.DepartmentId == membership.DefaultDepartmentId))
            .FirstOrDefault(candidate => candidate is not null)
            ?.DepartmentName
            ?? string.Empty;

        return new UserInfo(UserId, Username, role, department, FullName, Email ?? string.Empty);
    }

    private static int GetRoleRank(string role) => role switch
    {
        "admin" => 4,
        "organization_admin" => 3,
        "recruiter" => 2,
        "business_panel" => 1,
        _ => 0,
    };
}

public sealed record AdminEntitlementResponse(string Source, DateTimeOffset EvaluatedAt, DateTimeOffset ValidUntil);

public sealed record OrganizationMembershipResponse(
    string OrganizationId,
    string OrganizationName,
    string DefaultDepartmentId,
    IReadOnlyList<DepartmentMembershipResponse> Departments);

public sealed record DepartmentMembershipResponse(string DepartmentId, string DepartmentName);

public sealed record ScopedAuthorizationResponse(
    string Role,
    string RoleLabel,
    string? OrganizationId,
    string? DepartmentId,
    string AssignmentSource);

public sealed record EntraAccessProfile(string Username, string FullName, string? Email);

public sealed record EntraAccessMembership(
    string Status,
    IReadOnlyList<string> DepartmentIds,
    string? DefaultDepartmentId);

public sealed record EntraDesiredRole(string Role, string? DepartmentId);

public sealed record PutEntraOrganizationAccessRequest(
    int ExpectedVersion,
    EntraAccessProfile Profile,
    EntraAccessMembership Membership,
    IReadOnlyList<EntraDesiredRole> RoleAssignments);

public sealed record UpdateEntraAccessUserRequest(
    int ExpectedVersion,
    EntraAccessProfile? Profile = null,
    bool? IsActive = null);

public sealed record EntraAccessUserPage(
    IReadOnlyList<EntraAccessUser> Items,
    string? NextCursor);

public sealed record EntraAccessUser(
    string ObjectId,
    string Username,
    string FullName,
    string? Email,
    bool IsActive,
    int AuthorizationVersion,
    IReadOnlyList<EntraOrganizationAccess> Organizations);

public sealed record EntraOrganizationAccess(
    string OrganizationId,
    string Status,
    IReadOnlyList<string> DepartmentIds,
    string? DefaultDepartmentId,
    IReadOnlyList<EntraAccessRoleAssignment> RoleAssignments);

public sealed record EntraAccessRoleAssignment(
    string Id,
    string Role,
    string OrganizationId,
    string? DepartmentId,
    string Source,
    string Status);

public sealed record OrganizationAdministrationOrganization(
    string Id,
    string Name,
    string Status,
    IReadOnlyList<OrganizationAdministrationDepartment> Departments);

public sealed record OrganizationAdministrationDepartment(
    string Id,
    string OrganizationId,
    string Name,
    string Status);

public sealed record OrganizationAdministrationMembership(
    string UserObjectId,
    string OrganizationId,
    IReadOnlyList<string> DepartmentIds,
    string DefaultDepartmentId);

public sealed record OrganizationAdministrationRoleAssignment(
    string Id,
    string UserObjectId,
    string Role,
    string OrganizationId,
    string? DepartmentId,
    string Source,
    string Status);

public sealed record CreateOrganizationRequest(string Name, string InitialDepartmentName);
public sealed record CreateDepartmentRequest(string Name);
public sealed record UpdateDepartmentRequest(string? Name = null, string? Status = null);
public sealed record RegisterOrganizationMembershipRequest(
    string UserObjectId,
    IReadOnlyList<string> DepartmentIds,
    string DefaultDepartmentId);
public sealed record GrantOrganizationRoleRequest(
    string UserObjectId,
    string Role,
    string? DepartmentId);

internal sealed record ApiErrorDetails(string Message, string? ErrorCode, string? CorrelationId);

public record UserInfo(string Id, string Username, string Role, string Department, string FullName, string Email, DateTime? LastLogin = null);
public record JobDto(string Id, string JobCode, string Title, string Department, string Organisation, DateTime PostingDate, string Status, string? CurrentConfigVersionId, string? JobDescription, string? CreatedBy, DateTime CreatedAt);
public record JobSummaryDto(string Id, string JobCode, string Title, string Department, string Organisation, DateTime PostingDate, string Status, string? CurrentConfigVersionId, string? JobDescription, string? CreatedBy, DateTime CreatedAt, string CreatedByName, int TotalApplications, int CompletedApplications);
public record CreateJobDto(string Title, string Department, string Organisation, DateTime PostingDate, string? RubricJson, string? MustHavesJson, string? DesiredCriteriaJson, int ScoringRunCount, string AggregationStrategy, double LonglistThreshold, double ShortlistThreshold, double VarianceThreshold, string? JobDescription, string? ExtractionId = null, string? ExtractionInstructionVersionId = null, string? OrganizationId = null, string? DepartmentId = null);
public record UpdateConfigDto(string? RubricJson, string? MustHavesJson, string? DesiredCriteriaJson, int ScoringRunCount, string AggregationStrategy, double LonglistThreshold, double ShortlistThreshold, double VarianceThreshold, string? ExtractionId = null, string? ExtractionInstructionVersionId = null, string? ExpectedConfigVersionId = null, string? RubricApprovalStatus = null);
public record ApplicationDto(string Id, string JobId, string CandidateRef, string? CandidateName, string? CandidateEmail, string Status, double? FinalScore, string? FinalDecision, double? Variance, DateTime CreatedAt, string? LastError = null, string? TestRunId = null);
public sealed record JobApplicationCountsDto(int Total, int Pending, int Uploading, int Shortlist, int Longlist, int Excluded, int Review, int Queued, int Scoring, int Complete, int Failed);
public sealed record CreateUploadItemRequest(Guid OccurrenceKey, int Ordinal, string FileName, string MimeType, long RawSizeBytes);
public sealed record CreateUploadSessionRequest(bool AllowDuplicates, IReadOnlyList<CreateUploadItemRequest> Items);
public sealed record UploadLimitsSnapshotDto(int FileConcurrency, long MaxIndividualFileBytes, long MaxInFlightBytes);
public sealed record UploadAggregateCountsDto(int Total, int WaitingOrThrottled, int ActiveOrRetrying, int Succeeded, int Skipped, int Failed, int Interrupted, int Terminal);
public sealed record UploadItemDto(string Id, string SessionId, Guid OccurrenceKey, int Ordinal, string FileName, string MimeType, long RawSizeBytes, string Status, int AttemptCount, string? ContentFingerprint, string? ApplicationId, string? OutcomeCode, string? OutcomeMessage, DateTime? NextRetryAt, DateTime CreatedAt, DateTime UpdatedAt, DateTime? CompletedAt, int ConcurrencyVersion);
public sealed record UploadSessionSummaryDto(string Id, string JobId, string Status, bool AllowDuplicates, UploadLimitsSnapshotDto Limits, UploadAggregateCountsDto Counts, int ProgressPercent, string CorrelationId, DateTime CreatedAt, DateTime? StartedAt, DateTime LastHeartbeatAt, DateTime? CompletedAt, int ConcurrencyVersion);
public sealed record UploadSessionDetailDto(string Id, string JobId, string Status, bool AllowDuplicates, UploadLimitsSnapshotDto Limits, UploadAggregateCountsDto Counts, int ProgressPercent, string CorrelationId, DateTime CreatedAt, DateTime? StartedAt, DateTime LastHeartbeatAt, DateTime? CompletedAt, int ConcurrencyVersion, IReadOnlyList<UploadItemDto> Items);
public sealed record UpdateUploadItemStatusRequest(Guid OccurrenceKey, string Status, int ExpectedConcurrencyVersion, string? OutcomeCode = null, string? OutcomeMessage = null, DateTime? NextRetryAt = null, int? TransportAttemptCount = null);
public sealed record UploadSettingsDto(int FileConcurrency, long MaxIndividualFileBytes, long MaxInFlightBytes, int ConcurrencyVersion, bool Persisted, DateTime? UpdatedAt, string? UpdatedBy,
    int ThroughputRefreshIntervalSeconds = 60, int StatusPollingIntervalSeconds = 60);
public sealed record UpdateUploadSettingsRequest(int FileConcurrency, long MaxIndividualFileBytes, long MaxInFlightBytes, int ExpectedConcurrencyVersion,
    int? ThroughputRefreshIntervalSeconds = null, int? StatusPollingIntervalSeconds = null);
public record ScoringRunDto(string Id, int RunIndex, double TotalScore, string CategoryScoresJson, string MustHaveEvaluationJson, string EvidenceCitationsJson, string ImprovementTipsJson, string AiModelId, string PromptVersion, int InputTokens, int OutputTokens, DateTime CreatedAt = default, string ReasoningLevel = "");
public record ReparseScoringRunResultDto(ScoringRunDto ScoringRun, bool FallbackParsingActivated, bool EligibilityFallbackActivated, bool TotalScoreFallbackActivated, bool GateDetected, string EligibilityPath, string Source);
public record AggregatedResultDto(string Id, double FinalScore, string Decision, double Variance, double Confidence, string ConsolidatedRationale, string MergedImprovementTipsJson);
public record DocumentDto(string Id, string FileName, string FileType, long FileSize, string? ContentBase64);
public record ExtractionDto(string Id, string NormalisedText, double ConfidenceScore, string Status);
public record ManualReviewDto(string RubricScoresJson, string OverallComment, double? AdjustedFinalScore, string AuditTrailJson, bool HumanEdited = false, string? FinalDecision = null);
public record SystemStatsDto(int Queued, int Extracting, int Scoring, int Aggregating, int Completed, int NeedsManualReview, int Failed, int TotalJobs, int TotalApplications);
public record ScoringThroughputDto(DateTimeOffset AsOfUtc, int ScoredLastHour, int ScoredLast24Hours, List<ScoringThroughputBucketDto> Hours);
public record ScoringThroughputBucketDto(DateTimeOffset StartUtc, DateTimeOffset EndUtc, int Count);
public record DlqItemDto(string Id, string EntityType, string EntityId, string FailureReason, int RetryCount, DateTime CreatedAt);
public record AuditEventDto(string Id, string Actor, string EventType, string EntityType, string EntityId, DateTime Timestamp, string CorrelationId);
public record ResetRequestDto(string Id, string UserId, string Username, string Reason, string Status, DateTime CreatedAt);
public record JobConfigDto(string? RubricJson, string? MustHavesJson, string? DesiredCriteriaJson, int ScoringRunCount, string AggregationStrategy, double LonglistThreshold, double ShortlistThreshold, double VarianceThreshold, string? RubricApprovalStatus = null, string? RubricSource = null, string? ExtractionId = null, string? ExtractionInstructionVersionId = null, string? Id = null, int VersionNumber = 0, ExtractionSummaryDto? Extraction = null);
public record ExtractionValidationFindingDto(string Code, string Severity, string Path, string Message);
public record ExtractionSummaryDto(string Id, string InstructionVersionId, string ProtectedContractVersion, string ValidationStatus, List<ExtractionValidationFindingDto> ValidationFindings, string SourceFileName, string SourceMimeType, DateTime CompletedAt, string CorrelationId);
public record ReasoningModelOptionDto(string Slot, string Deployment, bool IsDefault);
public record ReasoningModelsResponseDto(string DefaultModel, string DefaultReasoningEffort, List<string> SupportedReasoningEfforts, List<ReasoningModelOptionDto> Models);
public record ExtractionInstructionVersionDto(string Id, int VersionNumber, string InstructionText, string ModelId, string ReasoningLevel, string ProtectedContractVersion, string Status, string ValidationStatus, string? ChangeNote, List<ExtractionValidationFindingDto> ValidationFindings, DateTime CreatedAt, string CreatedBy, DateTime? ValidatedAt, string? ValidatedBy, DateTime? ActivatedAt, string? ActivatedBy, int ConcurrencyVersion);
public record ExtractionInstructionVersionDetailDto(string Id, int VersionNumber, string InstructionText, string ModelId, string ReasoningLevel, string ProtectedContractVersion, string Status, string ValidationStatus, string? ChangeNote, List<ExtractionValidationFindingDto> ValidationFindings, JsonElement ProtectedContract, DateTime CreatedAt, string CreatedBy, DateTime? ValidatedAt, string? ValidatedBy, DateTime? ActivatedAt, string? ActivatedBy, int ConcurrencyVersion);
public record RubricCategoryV2Dto(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("weight")] double Weight,
    [property: JsonPropertyName("description")] string? Description,
    [property: JsonPropertyName("order")] int Order);
public record RubricItemDto(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("categoryId")] string CategoryId,
    [property: JsonPropertyName("text")] string Text,
    [property: JsonPropertyName("requirementType")] string RequirementType,
    [property: JsonPropertyName("order")] int Order,
    [property: JsonPropertyName("sourceText")] string? SourceText,
    [property: JsonPropertyName("sourceLocation")] string? SourceLocation,
    [property: JsonPropertyName("sourceRequirementId")] string? SourceRequirementId,
    [property: JsonPropertyName("reviewStatus")] string ReviewStatus,
    [property: JsonPropertyName("createdFrom")] string CreatedFrom);
public record RubricEnvelopeDto(
    [property: JsonPropertyName("schemaVersion")] string SchemaVersion,
    [property: JsonPropertyName("legacySourceVersionId")] string? LegacySourceVersionId,
    [property: JsonPropertyName("categories")] List<RubricCategoryV2Dto> Categories,
    [property: JsonPropertyName("items")] List<RubricItemDto> Items);
public record JobSpecExtractionRecordDto(string Id, string Purpose, string InstructionVersionId, string ProtectedContractVersion, string SourceFileName, string SourceMimeType, string SourceSha256, string RawResponse, string? NormalizedResponseJson, string ValidationStatus, List<ExtractionValidationFindingDto> ValidationFindings, string? JobId, string? JobConfigVersionId, DateTime CreatedAt, string CreatedBy, DateTime CompletedAt, string CorrelationId);
public record ExtractionResultDto(string ExtractionId, string InstructionVersionId, string ProtectedContractVersion, string ValidationStatus, List<ExtractionValidationFindingDto> ValidationFindings, string? Title, string? JobDescription, string? Department, string? Organization, RubricEnvelopeDto Rubric);
public record ExtractionFailureDto(string ExtractionId, string InstructionVersionId, string ProtectedContractVersion, string ValidationStatus, List<ExtractionValidationFindingDto> ValidationFindings);
public record ExtractSpecResult(string? Title, string? Department, string? Organisation, string? JobDescription, List<MustHaveItem>? MustHaves, List<DesiredCriterionItem>? DesiredCriteria, List<RubricCategoryItem>? Rubric);
public record ExtractRubricResult(string? Title, List<RubricCategoryItem>? Categories);
public record MustHaveItem(string Criterion, string? Description);
public record DesiredCriterionItem(string Qualification, string? Description);
public record RubricCategoryItem(string Name, double Weight, string? Description);
public record ProcessJobResponse(int Processed, int Total, List<string> Errors, int Queued = 0);
public record ReAggregateResponse(int Updated, int Total, string? Error);
public record ScoringPromptDto(string Id, string JobId, int VersionNumber, string PromptText, string Status, DateTime CreatedAt, DateTime LastModifiedAt, string Author, int? Rating, string? Comments, string Source, string? GenerationMetadataJson, string? GenerationInstructionVersionId = null, string ModelId = "", string ReasoningLevel = "", string? ApprovedTestRunId = null, string? ApprovedModelId = null, string? ApprovedReasoningLevel = null);
public record PromptTestRunDto(string Id, string JobId, string PromptId, string Status, string ApplicationIdsJson, DateTime CreatedAt, DateTime? CompletedAt, string? ReviewedBy, string? ReviewNotes, string ModelId = "", string ReasoningLevel = "", string? ApprovedModelId = null, string? ApprovedReasoningLevel = null);
public sealed record PromptProfileStatusDto(string PromptId, string ModelId, string ReasoningLevel, string CurrentModelId, string CurrentReasoningLevel, bool IsMatch, bool HasExactProfileApprovedTest, string? ApprovedTestRunId, string? MismatchMessage);
public sealed record PromptGenerationInstructionDto(string Id, string? JobId, int VersionNumber, string InstructionText, string ModelId, string ReasoningLevel, string Status, string? ChangeNote, DateTime CreatedAt, string CreatedBy, DateTime? ActivatedAt, string? ActivatedBy);
public record TestRunApplicationDetailDto(ApplicationDto Application, List<ScoringRunDto> ScoringRuns);
public record PromptTestRunDetailDto(PromptTestRunDto TestRun, List<TestRunApplicationDetailDto> Applications);
public record ReconcilePromptTestRunsResponseDto(int HealedCount, List<PromptTestRunDto> Runs);
public record CreatePromptRequest(string PromptText, string Source, string? GenerationMetadataJson, string ModelId, string ReasoningLevel);
public record GeneratePromptResult(string PromptText, string? GenerationMetadataJson);
public record RecruiterAnalyticsDto(string RecruiterId, string RecruiterName, string Department, int ApplicationsInQueue, int ManualReviewsPerformed, int ShortlistRecommendations, double? AverageProcessingTime, int ActiveJobs);
public record DepartmentAnalyticsDto(string Department, int TotalRecruiters, int ApplicationsInQueue, int ManualReviewsPerformed, int ShortlistRecommendations, int ActiveJobs, List<RecruiterAnalyticsDto> Recruiters);
