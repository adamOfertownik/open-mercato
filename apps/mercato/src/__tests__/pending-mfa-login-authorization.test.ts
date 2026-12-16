/**
 * A password login for an account with an active MFA method must not yield a
 * credential that can open staff APIs or backend pages, or be exchanged for a
 * completed session, until the second factor succeeds.
 *
 * MFA prepare, verify, and recovery stay reachable with that pre-MFA credential.
 */
import React from 'react'
import { NextRequest } from 'next/server'
import { signJwt } from '@open-mercato/shared/lib/auth/jwt'
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { interceptors as securityLoginInterceptors } from '@open-mercato/enterprise/modules/security/api/interceptors'
import { RoleAcl, Session, User, UserAcl } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'

const userId = '11111111-1111-4111-8111-111111111111'
const tenantId = '22222222-2222-4222-8222-222222222222'
const organizationId = '33333333-3333-4333-8333-333333333333'
const sessionId = '88888888-8888-4888-8888-888888888888'
const victimEmail = 'victim@example.com'
const renamedEmail = 'renamed@example.com'
const loginPassword = 'placeholder-password'

const cookieJar: Record<string, string | undefined> = {}

const findOneWithDecryption = jest.fn()
const findWithDecryption = jest.fn()
const commandExecute = jest.fn()

const userRecord = {
  id: userId,
  email: victimEmail,
  passwordHash: 'hash',
  tenantId,
  organizationId,
  isConfirmed: true,
}

const authService = {
  findUsersByEmail: jest.fn(async () => [userRecord]),
  findUserByEmailAndTenant: jest.fn(async () => userRecord),
  verifyPassword: jest.fn(async () => true),
  getUserRoles: jest.fn(async () => ['admin']),
  updateLastLoginAt: jest.fn(async () => undefined),
  createSession: jest.fn(async () => ({
    session: { id: sessionId },
    token: 'placeholder-refresh-token',
  })),
}

const rbacService = {
  loadAcl: jest.fn(async () => ({
    isSuperAdmin: false,
    features: ['customers.people.view', 'customers.people.manage', 'security.admin.manage', 'eudr.submissions.view'],
    organizations: [organizationId],
  })),
  userHasAllFeatures: jest.fn(async () => true),
}

const entityManager = {
  find: jest.fn(async (entity: { name?: string }) => {
    if (entity === Organization || entity?.name === 'Organization') {
      return [{ id: organizationId, descendantIds: [] }]
    }
    return []
  }),
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'authService') return authService
      if (name === 'eventBus') return { emitEvent: async () => undefined }
      if (name === 'em') return entityManager
      if (name === 'rbacService') return rbacService
      if (name === 'commandBus') return { execute: commandExecute }
      if (name === 'mfaVerificationService') {
        return {
          createChallenge: async () => ({
            challengeId: 'challenge-1',
            availableMethods: [{ type: 'totp', label: 'Authenticator App', icon: 'Smartphone' }],
          }),
          prepareChallenge: async () => ({ clientData: {} }),
          verifyChallenge: async () => false,
          verifyRecoveryCode: async () => false,
        }
      }
      if (name === 'mfaService') return { getUserMethods: async () => [] }
      if (name === 'mfaEnforcementService') {
        return { checkUserCompliance: async () => ({ compliant: true, enforced: false }) }
      }
      return null
    },
  }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
    locale: 'en',
    dict: {},
  }),
}))

jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null, compoundKey: null })),
  resetAuthRateLimit: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/auth/events', () => ({
  emitAuthEvent: jest.fn(async () => undefined),
}))

jest.mock('@/bootstrap-api', () => ({
  bootstrap: jest.fn(),
  isBootstrapped: jest.fn(() => true),
}))

jest.mock('@/bootstrap', () => ({
  bootstrap: jest.fn(),
  isBootstrapped: jest.fn(() => true),
}))

jest.mock('@/.mercato/generated/api-route-shards.generated', () => ({
  apiRouteFacades: [],
}))

jest.mock('@/.mercato/generated/backend-route-shards.generated', () => ({
  backendRouteFacades: [],
}))

jest.mock('@/.mercato/generated/backend-middleware.generated', () => {
  const securityMiddleware = jest.requireActual(
    '@open-mercato/enterprise/modules/security/backend/middleware',
  ) as { middleware: unknown[] }
  return {
    backendMiddlewareEntries: [
      { moduleId: 'security', middleware: securityMiddleware.middleware },
    ],
  }
})

jest.mock('@open-mercato/shared/modules/registry', () => ({
  findRouteManifestMatch: jest.fn(() => ({
    route: {
      requireAuth: true,
      requireRoles: [],
      requireFeatures: ['customers.people.view'],
      title: 'People',
      load: async () => function ProtectedStaffPage() {
        return React.createElement('div', { 'data-protected': 'staff-page' })
      },
    },
    params: {},
  })),
  getBackendRouteManifests: jest.fn(() => []),
  registerBackendRouteManifests: jest.fn(),
  findApiRouteManifestMatch: jest.fn(),
  getApiRouteManifests: jest.fn(() => []),
  registerApiRouteManifests: jest.fn(),
}))

jest.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieJar[name]
      return value === undefined ? undefined : { value }
    },
  }),
  headers: async () => ({ get: () => null }),
}))

const redirect = jest.fn((href?: string) => {
  throw new Error(`REDIRECT ${href ?? ''}`)
})

jest.mock('next/navigation', () => ({
  redirect: (href?: string) => redirect(href),
  notFound: () => {
    throw new Error('NOT_FOUND')
  },
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: (props: { href?: string; children?: React.ReactNode }) => React.createElement('a', { href: props.href }, props.children),
}))

jest.mock('@open-mercato/ui/backend/AppShell', () => ({
  ApplyBreadcrumb: () => React.createElement('div', null, 'Breadcrumb'),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  AccessDeniedMessage: () => React.createElement('div', { 'data-testid': 'access-denied' }),
}))

jest.mock('@open-mercato/ui/backend/dashboard', () => ({
  DashboardScreen: function DashboardScreen() {
    return React.createElement('div', { 'data-protected': 'dashboard' })
  },
}))

import { checkAuthorization } from '@/app/api/[...slug]/route'
import { POST as login } from '@open-mercato/core/modules/auth/api/login'
import { GET as getProfile, PUT as updateProfile } from '@open-mercato/core/modules/auth/api/profile/route'
import { POST as verifyMfa } from '@open-mercato/enterprise/modules/security/api/mfa/verify/route'
import { POST as prepareMfa } from '@open-mercato/enterprise/modules/security/api/mfa/prepare/route'
import { POST as recoverMfa } from '@open-mercato/enterprise/modules/security/api/mfa/recovery/route'
import { resolveAuthFromRequestDetailed } from '@open-mercato/shared/lib/auth/server'

const peopleMetadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.people.view'] },
}
const supplierComplianceMetadata = {
  GET: { requireAuth: true, requireFeatures: ['eudr.submissions.view'] },
}
const mfaComplianceMetadata = {
  GET: { requireAuth: true, requireFeatures: ['security.admin.manage'] },
}
import BackendCatchAll from '@/app/(backend)/backend/[...slug]/page'
import BackendIndex from '@/app/(backend)/backend/page'

type StaffMetadata = { requireAuth?: boolean; requireFeatures?: string[] }

function installLiveAccount() {
  findOneWithDecryption.mockImplementation(async (...args: unknown[]) => {
    const entity = args[1]
    if (entity === Session) {
      return {
        id: sessionId,
        deletedAt: null,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        user: { id: userId },
      }
    }
    if (entity === User) {
      return {
        id: userId,
        tenantId,
        organizationId,
        email: victimEmail,
        isConfirmed: true,
        deletedAt: null,
      }
    }
    if (entity === UserAcl || entity === RoleAcl) return null
    return null
  })
  findWithDecryption.mockResolvedValue([])
}

function bearerRequest(url: string, token: string | null, method = 'GET', body?: string): NextRequest {
  const headers = new Headers()
  if (token) {
    headers.set('authorization', `Bearer ${token}`)
    headers.set('cookie', `auth_token=${encodeURIComponent(token)}`)
  }
  if (body !== undefined) headers.set('content-type', 'application/json')
  return new NextRequest(url, { method, headers, body })
}

async function staffGateAllows(metadata: StaffMetadata, token: string | null, url: string): Promise<boolean> {
  const request = bearerRequest(url, token)
  const resolution = await resolveAuthFromRequestDetailed(request)
  const decision = await checkAuthorization(metadata, resolution.auth, request)
  return resolution.auth !== null && decision === null
}

function readAuthCookie(response: Response): string | null {
  const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  const combined = cookies.length > 0 ? cookies.join('\n') : (response.headers.get('set-cookie') ?? '')
  const match = combined.match(/(?:^|\n|, )auth_token=([^;]+)/)
  if (!match?.[1]) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1]
  }
}

function rendersProtected(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  if (Array.isArray(node)) return node.some((child) => rendersProtected(child))
  const element = node as {
    type?: unknown
    props?: { children?: unknown; 'data-protected'?: string }
  }
  if (element.props?.['data-protected']) return true
  if (typeof element.type === 'function') {
    const rendered = (element.type as (props: unknown) => unknown)(element.props ?? {})
    return rendersProtected(rendered)
  }
  return rendersProtected(element.props?.children)
}

async function pageIsBlocked(render: () => Promise<unknown>): Promise<boolean> {
  try {
    const rendered = await render()
    return !rendersProtected(rendered)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return message.startsWith('REDIRECT') || message === 'NOT_FOUND'
  }
}

function completedSessionToken(): string {
  return signJwt({
    sub: userId,
    sid: sessionId,
    tenantId,
    orgId: organizationId,
    email: victimEmail,
    roles: ['admin'],
  })
}

async function loginWithActiveMfa(): Promise<{ status: number; token: string | null }> {
  const form = new FormData()
  form.set('email', victimEmail)
  form.set('password', loginPassword)
  const response = await login(new Request('http://localhost/api/auth/login', { method: 'POST', body: form }))
  const body = await response.json() as { token?: unknown }
  const cookieToken = readAuthCookie(response)
  const bodyToken = typeof body.token === 'string' ? body.token : null
  return { status: response.status, token: cookieToken ?? bodyToken }
}

describe('pre-MFA login credential', () => {
  beforeEach(() => {
    delete process.env.OM_SECURITY_MFA_EMERGENCY_BYPASS
    registerApiInterceptors([{ moduleId: 'security', interceptors: securityLoginInterceptors }])
    jest.clearAllMocks()
    installLiveAccount()
    commandExecute.mockResolvedValue({
      result: {
        id: userId,
        email: renamedEmail,
        tenantId,
        organizationId,
      },
    })
    for (const key of Object.keys(cookieJar)) delete cookieJar[key]
  })

  it('does not authorize staff APIs that a completed session for the same account can open', async () => {
    const completed = completedSessionToken()
    const loginResult = await loginWithActiveMfa()
    expect(loginResult.status).toBe(200)
    expect(loginResult.token).toBeTruthy()
    const pending = loginResult.token as string

    const staffRoutes: Array<{ metadata: StaffMetadata; url: string }> = [
      { metadata: peopleMetadata.GET, url: 'http://localhost/api/customers/people' },
      { metadata: supplierComplianceMetadata.GET, url: 'http://localhost/api/eudr/suppliers/compliance' },
      { metadata: mfaComplianceMetadata.GET, url: 'http://localhost/api/security/enforcement/compliance' },
      { metadata: { requireAuth: true }, url: 'http://localhost/api/auth/profile' },
    ]

    for (const route of staffRoutes) {
      expect(await staffGateAllows(route.metadata, completed, route.url)).toBe(true)
      expect(await staffGateAllows(route.metadata, pending, route.url)).toBe(false)
    }

    const profileRead = await getProfile(bearerRequest('http://localhost/api/auth/profile', pending))
    expect(profileRead.ok).toBe(false)
    const profileBody = await profileRead.json() as Record<string, unknown>
    expect(profileBody.email).toBeUndefined()

    const completedProfile = await getProfile(bearerRequest('http://localhost/api/auth/profile', completed))
    expect(completedProfile.ok).toBe(true)
  })

  it('does not let a profile update turn the pre-MFA credential into a completed session', async () => {
    const loginResult = await loginWithActiveMfa()
    expect(loginResult.token).toBeTruthy()
    const pending = loginResult.token as string

    const response = await updateProfile(bearerRequest(
      'http://localhost/api/auth/profile',
      pending,
      'PUT',
      JSON.stringify({ email: renamedEmail }),
    ))
    const upgraded = readAuthCookie(response)
    if (upgraded) {
      expect(await staffGateAllows(
        peopleMetadata.GET,
        upgraded,
        'http://localhost/api/customers/people',
      )).toBe(false)
      expect(await staffGateAllows(
        { requireAuth: true },
        upgraded,
        'http://localhost/api/auth/profile',
      )).toBe(false)
    }
    if (response.ok) {
      expect(upgraded).toBeTruthy()
    }
  })

  it('does not open requireAuth backend pages', async () => {
    const completed = completedSessionToken()
    const loginResult = await loginWithActiveMfa()
    expect(loginResult.token).toBeTruthy()
    const pending = loginResult.token as string

    cookieJar.auth_token = completed
    expect(await pageIsBlocked(() => BackendCatchAll({
      params: Promise.resolve({ slug: ['customers', 'people'] }),
    }))).toBe(false)
    expect(await pageIsBlocked(() => BackendIndex())).toBe(false)

    cookieJar.auth_token = pending
    expect(await pageIsBlocked(() => BackendCatchAll({
      params: Promise.resolve({ slug: ['customers', 'people'] }),
    }))).toBe(true)
    expect(await pageIsBlocked(() => BackendIndex())).toBe(true)
  })

  it('still accepts the pre-MFA credential on MFA prepare, verify, and recovery', async () => {
    const loginResult = await loginWithActiveMfa()
    expect(loginResult.token).toBeTruthy()
    const pending = loginResult.token as string
    const mfaRoutes = [
      { url: 'http://localhost/api/security/mfa/prepare', handler: prepareMfa, metadata: { requireAuth: true } },
      { url: 'http://localhost/api/security/mfa/verify', handler: verifyMfa, metadata: { requireAuth: true } },
      { url: 'http://localhost/api/security/mfa/recovery', handler: recoverMfa, metadata: { requireAuth: true } },
    ]

    for (const route of mfaRoutes) {
      const request = bearerRequest(route.url, pending, 'POST', JSON.stringify({}))
      const resolution = await resolveAuthFromRequestDetailed(request)
      const decision = await checkAuthorization(route.metadata, resolution.auth, request)
      expect(resolution.auth).toBeTruthy()
      expect(decision).toBeNull()

      const response = await route.handler(bearerRequest(route.url, pending, 'POST', JSON.stringify({})))
      expect(response.status).not.toBe(401)
    }
  })
})
