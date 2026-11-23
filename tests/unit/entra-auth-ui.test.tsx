// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { LoginForm } from '@/components/LoginForm'
import { ProtectedRoute } from '@/components/ProtectedRoute'
import { UserMenu } from '@/components/UserMenu'
import {
  configureAuthenticatedTransport,
  fetchWithAuthentication,
  resetAuthenticatedTransport,
} from '@/lib/api-real'
import { authorizationContextToUser } from '@/lib/auth'
import type { AuthorizationContext, User } from '@/types'
import { AuthProvider, useAuth } from '@/hooks/useAuth'
import { authApi, TalentMatchApiError } from '@/lib/api'

const msal = vi.hoisted(() => {
  const account = { homeAccountId: 'synthetic', username: 'synthetic@example.test' }
  return { accounts: [account], inProgress: 'none', instance: {
    getActiveAccount: () => account, getAllAccounts: () => [account],
    acquireTokenSilent: async () => ({ accessToken: 'synthetic-not-reusable' }),
    loginRedirect: async () => {}, logoutRedirect: async () => {},
  } }
})
vi.mock('@azure/msal-react', () => ({ useMsal: () => msal }))
vi.mock('@azure/msal-browser', () => ({
  InteractionStatus: { None: 'none' },
  InteractionRequiredAuthError: class extends Error {},
}))
vi.mock('@/lib/msal-config', () => ({
  appAuthMode: 'entra', getEntraApiScope: () => 'api://synthetic/access_as_user',
  getEntraLoginRequest: () => ({ scopes: ['api://synthetic/access_as_user'] }),
}))

function AuthorityProbe() {
  const auth = useAuth()
  return <div><span>{auth.status}</span>{auth.user?.role === 'admin' && <button>Global controls</button>}
    {auth.error && <p role="alert">{auth.error.message}</p>}</div>
}

function currentGroupContext(): AuthorizationContext {
  return { userId: 'member', tenantId: 'tenant', objectId: 'member', username: 'Synthetic',
    fullName: 'Synthetic member', email: null, globalRole: 'admin', administrationMode: 'group',
    authorityVersion: 2, authorizationVersion: 1, memberships: [],
    authorizations: [{ role: 'admin', roleLabel: 'Admin', assignmentSource: 'system_group', organizationId: null, departmentId: null }],
    tokenIssuedAt: new Date().toISOString(), refreshRequiredAt: new Date(Date.now() + 1000).toISOString() }
}

const entraUser: User = {
  userId: 'user-1',
  username: 'ada@example.com',
  role: 'admin',
  authenticationProvider: 'entra',
  fullName: 'Ada Lovelace',
  email: 'ada@example.com',
  createdAt: '2026-07-25T00:00:00.000Z',
}

afterEach(() => {
  cleanup()
  resetAuthenticatedTransport()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('Entra authentication UI', () => {
  it('the actual provider removes controls exactly at expiry before an unresolved context refresh, then shows safe denial', async () => {
    vi.useFakeTimers()
    let rejectRefresh!: (error: Error) => void
    const refresh = new Promise<AuthorizationContext>((_resolve, reject) => { rejectRefresh = reject })
    const context = vi.spyOn(authApi, 'getAuthorizationContext').mockResolvedValueOnce(currentGroupContext())
      .mockReturnValueOnce(refresh)
    render(<AuthProvider><AuthorityProbe /></AuthProvider>)
    await act(async () => { await Promise.resolve() })
    expect(screen.getByText('Global controls')).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(999) })
    expect(screen.getByText('Global controls')).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(screen.queryByText('Global controls')).toBeNull()
    expect(screen.getByText('loading')).toBeTruthy()
    expect(context).toHaveBeenCalledTimes(2)
    await act(async () => { rejectRefresh(new TalentMatchApiError('Current access was removed.', 403, 'assignment_missing')) })
    expect(screen.getByText('access-denied')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toBe('Current access was removed.')
  })

  it('a product mutation denial refreshes actual provider authority once and never replays the mutation', async () => {
    const context = vi.spyOn(authApi, 'getAuthorizationContext').mockResolvedValueOnce({
      ...currentGroupContext(), refreshRequiredAt: new Date(Date.now() + 60_000).toISOString(),
    })
      .mockRejectedValueOnce(new TalentMatchApiError('Current access was removed.', 403, 'assignment_missing'))
    const http = vi.fn(async () => new Response('{}', { status: 403 }))
    vi.stubGlobal('fetch', http)
    render(<AuthProvider><AuthorityProbe /></AuthProvider>)
    await waitFor(() => expect(screen.getByText('Global controls')).toBeTruthy())
    await act(async () => { await fetchWithAuthentication('/api/jobs', { method: 'POST' }) })
    expect(screen.queryByText('Global controls')).toBeNull()
    expect(context).toHaveBeenCalledTimes(2)
    expect(http).toHaveBeenCalledOnce()
  })
  it('derived group Admin sees all global menu destinations without local-user management or scoped grants', async () => {
    const user = authorizationContextToUser({ userId: 'member', tenantId: 'tenant', objectId: 'member',
      username: 'Synthetic', fullName: 'Synthetic member', email: null, globalRole: 'admin',
      administrationMode: 'group', authorityVersion: 2, authorizationVersion: 1, memberships: [],
      authorizations: [{ role: 'admin', roleLabel: 'Admin', assignmentSource: 'system_group', organizationId: null, departmentId: null }],
      tokenIssuedAt: new Date().toISOString(), refreshRequiredAt: new Date(Date.now() + 60_000).toISOString(),
    })
    render(<UserMenu authMode="entra" user={user} onLogout={vi.fn()}
      onManageExtractionInstructions={vi.fn()} onManageUploadSettings={vi.fn()}
      onManageEntraAccess={vi.fn()} onManageOrganization={vi.fn()} />)
    fireEvent.pointerDown(screen.getByRole('button', { name: /synthetic member/i }), { button: 0 })
    for (const label of ['Extraction Instructions', 'Settings', 'Manage Entra Access', 'Manage Organization'])
      expect(await screen.findByText(label)).toBeTruthy()
    expect(screen.queryByText('Manage Users')).toBeNull()
    expect(screen.queryByText('Change Password')).toBeNull()
  })
  it('uses the explicit default for initial context without broadening scoped authorization', () => {
    const context: AuthorizationContext = {
      userId: 'user-1',
      tenantId: 'tenant-1',
      objectId: 'object-1',
      username: 'ada@example.com',
      fullName: 'Ada Lovelace',
      email: 'ada@example.com',
      globalRole: null,
      authorizationVersion: 7,
      memberships: [{
        organizationId: 'organization-1',
        organizationName: 'Analytical Engines',
        defaultDepartmentId: 'department-default',
        departments: [
          { departmentId: 'department-authorized', departmentName: 'Authorized first' },
          { departmentId: 'department-default', departmentName: 'Explicit default' },
        ],
      }],
      authorizations: [{
        role: 'business_panel',
        roleLabel: 'Business Panel',
        organizationId: 'organization-1',
        departmentId: 'department-authorized',
        assignmentSource: 'delegated',
      }],
      tokenIssuedAt: '2026-07-31T10:00:00.000Z',
      refreshRequiredAt: '2026-07-31T10:15:00.000Z',
    }

    const user = authorizationContextToUser(context)

    expect(user.department).toBe('Explicit default')
    expect(user.role).toBe('business_panel')
    expect(context.authorizations).toHaveLength(1)
    expect(context.authorizations[0].departmentId).toBe('department-authorized')
  })

  it('offers Microsoft sign-in without password or reset controls', () => {
    const onEntraLogin = vi.fn()

    render(
      <LoginForm
        authMode="entra"
        onEntraLogin={onEntraLogin}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /sign in with microsoft/i }))

    expect(onEntraLogin).toHaveBeenCalledOnce()
    expect(screen.queryByLabelText(/username/i)).toBeNull()
    expect(screen.queryByLabelText(/password/i)).toBeNull()
    expect(screen.queryByText(/password reset/i)).toBeNull()
  })

  it('renders a dedicated loading state', () => {
    render(
      <ProtectedRoute status="loading">
        <div>Protected content</div>
      </ProtectedRoute>,
    )

    expect(screen.getByRole('status').textContent).toMatch(/signing you in/i)
    expect(screen.queryByText('Protected content')).toBeNull()
  })

  it('renders a safe access-denied state with its correlation ID', () => {
    render(
      <ProtectedRoute
        status="access-denied"
        error={{
          kind: 'access-denied',
          message: 'Your account is signed in but has not been assigned access.',
          correlationId: 'correlation-123',
        }}
      >
        <div>Protected content</div>
      </ProtectedRoute>,
    )

    expect(screen.getByRole('heading', { name: /access denied/i })).toBeTruthy()
    expect(screen.getByText(/has not been assigned access/i)).toBeTruthy()
    expect(screen.getByText(/correlation-123/i)).toBeTruthy()
  })

  it('renders an identity-provider error that can start sign-in again', () => {
    const onSignIn = vi.fn()

    render(
      <ProtectedRoute
        status="provider-error"
        error={{ kind: 'provider-error', message: 'Microsoft sign-in is temporarily unavailable.' }}
        onSignIn={onSignIn}
      >
        <div>Protected content</div>
      </ProtectedRoute>,
    )

    fireEvent.click(screen.getByRole('button', { name: /try microsoft sign-in again/i }))

    expect(onSignIn).toHaveBeenCalledOnce()
  })

  it('keeps logout while hiding password workflows in the Entra user menu', async () => {
    const onLogout = vi.fn()

    render(
      <UserMenu
        authMode="entra"
        user={entraUser}
        onLogout={onLogout}
      />,
    )

    fireEvent.pointerDown(screen.getByRole('button', { name: /ada lovelace/i }), {
      button: 0,
      ctrlKey: false,
    })

    await waitFor(() => expect(screen.getByText('Sign Out')).toBeTruthy())
    expect(screen.queryByText('Change Password')).toBeNull()
    expect(screen.queryByText('Request Password Reset')).toBeNull()

    fireEvent.click(screen.getByText('Sign Out'))
    expect(onLogout).toHaveBeenCalledOnce()
  })

  it('offers Entra access management only to Entra administration roles', async () => {
    const onManageEntraAccess = vi.fn()
    const view = render(
      <UserMenu
        authMode="entra"
        user={{ ...entraUser, role: 'organization_admin' }}
        onManageEntraAccess={onManageEntraAccess}
        onLogout={vi.fn()}
      />,
    )

    fireEvent.pointerDown(view.getByRole('button', { name: /ada lovelace/i }), { button: 0 })
    fireEvent.click(await screen.findByText('Manage Entra Access'))
    expect(onManageEntraAccess).toHaveBeenCalledOnce()

    view.rerender(
      <UserMenu
        authMode="entra"
        user={{ ...entraUser, role: 'recruiter' }}
        onManageEntraAccess={onManageEntraAccess}
        onLogout={vi.fn()}
      />,
    )
    fireEvent.pointerDown(view.getByRole('button', { name: /ada lovelace/i }), { button: 0 })
    await waitFor(() => expect(screen.queryByText('Manage Entra Access')).toBeNull())
  })
})

describe('Entra authenticated transport', () => {
  it('attaches bearer tokens only to the configured TalentMatch API', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    const acquireAccessToken = vi.fn(async () => 'access-token')
    vi.stubGlobal('fetch', fetchMock)
    configureAuthenticatedTransport({
      authMode: 'entra',
      apiOrigin: 'https://talent.example',
      acquireAccessToken,
    })

    await fetchWithAuthentication('https://talent.example/api/jobs')
    await fetchWithAuthentication('https://other.example/api/jobs')

    expect(acquireAccessToken).toHaveBeenCalledOnce()
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('Authorization')).toBe('Bearer access-token')
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).has('Authorization')).toBe(false)
  })

  it('forces one token refresh and retries one idempotent stale request', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'token_stale' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
    const acquireAccessToken = vi.fn(async ({ forceRefresh }: { forceRefresh: boolean }) => (
      forceRefresh ? 'fresh-token' : 'cached-token'
    ))
    vi.stubGlobal('fetch', fetchMock)
    configureAuthenticatedTransport({ authMode: 'entra', acquireAccessToken })

    const response = await fetchWithAuthentication('/api/jobs')

    expect(response.status).toBe(200)
    expect(acquireAccessToken).toHaveBeenNthCalledWith(1, { forceRefresh: false })
    expect(acquireAccessToken).toHaveBeenNthCalledWith(2, { forceRefresh: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not replay a non-idempotent request after token_stale', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: 'token_stale' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    }))
    const acquireAccessToken = vi.fn(async () => 'cached-token')
    vi.stubGlobal('fetch', fetchMock)
    configureAuthenticatedTransport({ authMode: 'entra', acquireAccessToken })

    const response = await fetchWithAuthentication('/api/jobs', { method: 'POST' })

    expect(response.status).toBe(401)
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(acquireAccessToken).toHaveBeenCalledOnce()
  })
})