/** @jest-environment node */
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { verifyJwt } from '@open-mercato/shared/lib/auth/jwt'
import { resolveCanonicalStaffAuthContext } from '@open-mercato/core/modules/auth/lib/sessionIntegrity'
import { Session, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { POST } from '@open-mercato/core/modules/auth/api/login'
import { MfaProviderRegistry } from '../../lib/mfa-provider-registry'
import type { MfaProviderInterface } from '../../lib/mfa-provider-interface'
import { MfaVerificationService } from '../../services/MfaVerificationService'
import { interceptors } from '../interceptors'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const SESSION_ID = '44444444-4444-4444-8444-444444444444'
const PLACEHOLDER_PASSWORD = 'placeholder-password'
const PLACEHOLDER_REFRESH_TOKEN = 'placeholder-refresh-token'
const PLACEHOLDER_JWT_SECRET = 'unit-test-jwt-secret-placeholder-value'

type MethodRow = {
  id: string
  userId: string
  tenantId: string
  type: string
  isActive: boolean
  secret: string | null
  providerMetadata: Record<string, unknown>
  deletedAt: null
  createdAt: Date
  lastUsedAt: null
}

type PolicyRow = {
  isEnforced: boolean
  allowedMethods: string[] | null
} | null

type AccountState = {
  methods: MethodRow[]
  policy: PolicyRow
  policyError: Error | null
  flushError: Error | null
  registerTotpProvider: boolean
}

const account: AccountState = {
  methods: [],
  policy: null,
  policyError: null,
  flushError: null,
  registerTotpProvider: true,
}

const authServiceMock = {
  findUsersByEmail: jest.fn(async (email: string) => [{
    id: USER_ID,
    email,
    passwordHash: 'hash',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    isConfirmed: true,
  }]),
  findUserByEmailAndTenant: jest.fn(async (email: string) => ({
    id: USER_ID,
    email,
    passwordHash: 'hash',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    isConfirmed: true,
  })),
  verifyPassword: jest.fn(async () => true),
  getUserRoles: jest.fn(async () => ['admin']),
  updateLastLoginAt: jest.fn(async () => undefined),
  createSession: jest.fn(async () => ({
    session: { id: SESSION_ID },
    token: PLACEHOLDER_REFRESH_TOKEN,
  })),
}

function totpMethod(): MethodRow {
  return {
    id: '55555555-5555-4555-8555-555555555555',
    userId: USER_ID,
    tenantId: TENANT_ID,
    type: 'totp',
    isActive: true,
    secret: null,
    providerMetadata: {},
    deletedAt: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    lastUsedAt: null,
  }
}

function buildVerificationService(): MfaVerificationService {
  const em = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
      id: '66666666-6666-4666-8666-666666666666',
      userId: String(data.userId),
      tenantId: String(data.tenantId),
      attempts: 0,
      expiresAt: data.expiresAt,
      verifiedAt: null,
    })),
    persist: jest.fn(),
    flush: jest.fn(async () => {
      if (account.flushError) throw account.flushError
    }),
    find: jest.fn(async () => account.methods.filter((method) => method.isActive && method.deletedAt === null)),
    findOne: jest.fn(async () => null),
    getConnection: jest.fn(() => ({ execute: async () => [] })),
  }
  const registry = new MfaProviderRegistry()
  if (account.registerTotpProvider) {
    const provider: MfaProviderInterface = {
      type: 'totp',
      label: 'Authenticator App',
      icon: 'Smartphone',
      allowMultiple: true,
      setupSchema: { parse: (value: unknown) => value } as MfaProviderInterface['setupSchema'],
      verifySchema: { parse: (value: unknown) => value } as MfaProviderInterface['verifySchema'],
      setup: async () => ({ setupId: 'setup-1', clientData: {} }),
      confirmSetup: async () => ({ metadata: {} }),
      prepareChallenge: async () => ({ clientData: {} }),
      verify: async () => true,
    }
    registry.register(provider)
  }
  const enforcement = {
    getEffectivePolicyForUser: jest.fn(async () => {
      if (account.policyError) throw account.policyError
      return account.policy
    }),
  }
  return new MfaVerificationService(
    em as never,
    registry,
    { verifyRecoveryCode: async () => false } as never,
    enforcement as never,
  )
}

const containerMock = {
  resolve: jest.fn((name: string) => {
    if (name === 'authService') return authServiceMock
    if (name === 'eventBus') return { emitEvent: jest.fn(async () => undefined) }
    if (name === 'em') return {}
    if (name === 'mfaVerificationService') return buildVerificationService()
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? '',
  }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => containerMock,
}))

jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: jest.fn(async () => ({ error: null, compoundKey: null })),
  resetAuthRateLimit: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/auth/events', () => ({
  emitAuthEvent: jest.fn(async () => undefined),
}))

function loginRequest(): Request {
  const form = new FormData()
  form.set('email', 'user@example.com')
  form.set('password', PLACEHOLDER_PASSWORD)
  return new Request('http://localhost/api/auth/login', { method: 'POST', body: form })
}

function readCookies(response: Response): Record<string, string> {
  const headers = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') ?? '']
  const cookies: Record<string, string> = {}
  for (const header of headers) {
    const first = header.split(';', 1)[0] ?? ''
    const separator = first.indexOf('=')
    if (separator <= 0) continue
    cookies[first.slice(0, separator)] = decodeURIComponent(first.slice(separator + 1))
  }
  return cookies
}

function entityName(entity: unknown): string {
  if (typeof entity === 'function' && entity.name) return entity.name
  if (typeof entity === 'string') return entity
  return ''
}

function staffRecords() {
  const user = {
    id: USER_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    email: 'user@example.com',
    isConfirmed: true,
    deletedAt: null,
  }
  const session = {
    id: SESSION_ID,
    user: USER_ID,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    deletedAt: null,
  }
  return { user, session }
}

async function staffApiAcceptsUnchallengedSession(token: string | undefined): Promise<boolean> {
  if (!token) return false
  const claims = verifyJwt(token)
  if (!claims || claims.mfa_pending === true) return false
  const { user, session } = staffRecords()
  const em = {
    getMetadata: () => ({ find: () => null }),
    find: async (entity: unknown) => {
      if (entity === UserRole || entityName(entity) === 'UserRole') return []
      return []
    },
    findOne: async (entity: unknown, where: Record<string, unknown>) => {
      const name = entityName(entity)
      if ((entity === Session || name === 'Session') && where.id === SESSION_ID && where.user === USER_ID) {
        return session
      }
      if ((entity === User || name === 'User') && where.id === USER_ID) return user
      if (entity === UserAcl || name === 'UserAcl') return null
      return null
    },
  }
  const auth = await resolveCanonicalStaffAuthContext(em as never, claims as never)
  return Boolean(auth && auth.sub === USER_ID && auth.mfa_pending !== true && auth.sid === SESSION_ID)
}

async function login(): Promise<{
  status: number
  body: Record<string, unknown>
  cookies: Record<string, string>
  unchallengedStaffSession: boolean
}> {
  const response = await POST(loginRequest())
  const body = await response.json() as Record<string, unknown>
  const cookies = readCookies(response)
  const bodyToken = typeof body.token === 'string' ? body.token : undefined
  const unchallengedStaffSession = (
    await staffApiAcceptsUnchallengedSession(cookies.auth_token)
    || await staffApiAcceptsUnchallengedSession(bodyToken)
  )
  return { status: response.status, body, cookies, unchallengedStaffSession }
}

function resetAccount(overrides: Partial<AccountState> = {}): void {
  account.methods = []
  account.policy = null
  account.policyError = null
  account.flushError = null
  account.registerTotpProvider = true
  Object.assign(account, overrides)
}

describe('password login when MFA challenge creation fails', () => {
  beforeEach(() => {
    process.env.JWT_SECRET = PLACEHOLDER_JWT_SECRET
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    delete process.env.OM_SECURITY_MFA_EMERGENCY_BYPASS
    resetAccount()
    registerApiInterceptors([
      { moduleId: 'security', interceptors },
    ])
    jest.clearAllMocks()
  })

  afterEach(() => {
    registerApiInterceptors([])
  })

  test('still issues a staff session when the account has no MFA method and no enforced policy', async () => {
    const outcome = await login()

    expect(outcome.status).toBe(200)
    expect(outcome.body.ok).toBe(true)
    expect(outcome.body.mfa_required).toBeUndefined()
    expect(outcome.unchallengedStaffSession).toBe(true)
    expect(outcome.cookies.session_token).toBe(PLACEHOLDER_REFRESH_TOKEN)
  })

  test('issues a pending challenge instead of a staff session when the enrolled method can be challenged', async () => {
    resetAccount({ methods: [totpMethod()] })

    const outcome = await login()

    expect(outcome.status).toBe(200)
    expect(outcome.body.mfa_required).toBe(true)
    expect(outcome.unchallengedStaffSession).toBe(false)
    expect(outcome.cookies.auth_token).toBeDefined()
    expect(verifyJwt(outcome.cookies.auth_token)?.mfa_pending).toBe(true)
    expect(outcome.cookies.session_token).toBeUndefined()
  })

  test('does not issue an unchallenged staff session when challenge persistence fails for an enrolled method', async () => {
    resetAccount({
      methods: [totpMethod()],
      flushError: new Error('storage unavailable'),
    })

    const outcome = await login()

    expect(outcome.unchallengedStaffSession).toBe(false)
    expect(outcome.cookies.session_token).toBeUndefined()
  })

  test('does not issue an unchallenged staff session when the enforcement policy lookup fails for an enrolled account', async () => {
    resetAccount({
      methods: [totpMethod()],
      policyError: new Error('policy store unavailable'),
    })

    const outcome = await login()

    expect(outcome.unchallengedStaffSession).toBe(false)
    expect(outcome.cookies.session_token).toBeUndefined()
  })

  test('does not issue an unchallenged staff session when the enrolled method has no registered provider', async () => {
    resetAccount({
      methods: [totpMethod()],
      registerTotpProvider: false,
    })

    const outcome = await login()

    expect(outcome.unchallengedStaffSession).toBe(false)
    expect(outcome.cookies.session_token).toBeUndefined()
  })

  test('does not issue an unchallenged staff session when an enforced allow-list matches none of the enrolled methods', async () => {
    resetAccount({
      methods: [totpMethod()],
      policy: { isEnforced: true, allowedMethods: ['passkey'] },
    })

    const outcome = await login()

    expect(outcome.unchallengedStaffSession).toBe(false)
    expect(outcome.cookies.session_token).toBeUndefined()
  })

  test('does not issue an unchallenged staff session when an enforced policy requires MFA and the account has no allowed method', async () => {
    resetAccount({
      policy: { isEnforced: true, allowedMethods: ['totp'] },
    })

    const outcome = await login()

    expect(outcome.unchallengedStaffSession).toBe(false)
    expect(outcome.cookies.session_token).toBeUndefined()
  })
})
