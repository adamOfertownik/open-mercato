import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Session, User } from '@open-mercato/core/modules/auth/data/entities'
import { signJwt, verifyJwt } from '@open-mercato/shared/lib/auth/jwt'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { UserMfaMethod } from '../../../data/entities'
import { createMfaProviderSetup } from '../../../lib/mfa-provider-interface'
import { MfaProviderRegistry } from '../../../lib/mfa-provider-registry'
import { OtpEmailProvider } from '../../../lib/providers/OtpEmailProvider'
import { TotpProvider } from '../../../lib/providers/TotpProvider'
import { MfaEnforcementService } from '../../../services/MfaEnforcementService'
import { MfaService } from '../../../services/MfaService'
import { MfaVerificationService } from '../../../services/MfaVerificationService'
import { setup as securitySetup } from '../../../setup'
import { interceptors } from '../../interceptors'
import { POST as prepareMfaChallenge } from '../prepare/route'
import { POST as beginMfaSetup, PUT as confirmMfaSetup } from '../provider/[providername]/route'
import { POST as verifyMfaChallenge } from '../verify/route'

process.env.TENANT_DATA_ENCRYPTION = 'false'
process.env.OM_TEST_MODE = 'true'
process.env.OM_SECURITY_MFA_EMERGENCY_BYPASS = 'false'
process.env.JWT_SECRET = 'placeholder-jwt-secret-for-tests-only-xxxx'
delete process.env.OM_TEST_EMAIL_CAPTURE_PATH

const ACCOUNT_EMAIL = 'staff@example.com'
const ATTACKER_EMAIL = 'attacker-inbox@example.com'
const USER_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORGANIZATION_ID = '33333333-3333-4333-8333-333333333333'
const SESSION_ID = '88888888-8888-4888-8888-888888888888'

type Row = Record<string, unknown> & { id: string }
type MemoryStore = Map<Function, Row[]>

let requestContainer: { resolve: (name: string) => unknown } | null = null

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => {
    if (!requestContainer) {
      throw new Error('[internal] request container is not ready')
    }
    return requestContainer
  },
}))

function matches(row: Row, query: Record<string, unknown>): boolean {
  return Object.entries(query).every(([key, expected]) => {
    if (expected && typeof expected === 'object' && !(expected instanceof Date) && '$in' in expected) {
      const list = (expected as { $in?: unknown[] }).$in
      return Array.isArray(list) && list.includes(row[key])
    }
    if (expected === null) return row[key] === null || row[key] === undefined
    return row[key] === expected
  })
}

function createMemoryEm(): EntityManager & { rows: (entity: Function) => Row[] } {
  const store: MemoryStore = new Map()
  const rows = (entity: Function): Row[] => {
    const existing = store.get(entity)
    if (existing) return existing
    const created: Row[] = []
    store.set(entity, created)
    return created
  }
  const em = {
    rows,
    create(_entity: Function, data: Record<string, unknown>) {
      const row = { id: randomUUID(), ...data } as Row
      rows(_entity).push(row)
      return row
    },
    persist() {
      return em
    },
    async flush() {
      return undefined
    },
    async find(entity: Function, query: Record<string, unknown>) {
      return rows(entity).filter((row) => matches(row, query))
    },
    async findOne(entity: Function, query: Record<string, unknown>) {
      return rows(entity).find((row) => matches(row, query)) ?? null
    },
    async count(entity: Function, query: Record<string, unknown>) {
      return rows(entity).filter((row) => matches(row, query)).length
    },
    getConnection() {
      return {
        execute: async () => [],
      }
    },
  }
  return em as unknown as EntityManager & { rows: (entity: Function) => Row[] }
}

function employeeCanManageMfa(required: string[]): boolean {
  const grants = securitySetup.defaultRoleFeatures?.employee ?? []
  return authorizeFeatures(required, {
    grantedFeatures: grants,
    unrestricted: false,
    scopeAllowed: true,
  })
}

function seedStaffAccount(em: EntityManager & { rows: (entity: Function) => Row[] }): void {
  em.rows(User).push({
    id: USER_ID,
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    email: ACCOUNT_EMAIL,
    isConfirmed: true,
    deletedAt: null,
  })
  em.rows(Session).push({
    id: SESSION_ID,
    user: USER_ID,
    deletedAt: null,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  })
  em.rows(UserMfaMethod).push({
    id: randomUUID(),
    userId: USER_ID,
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    type: 'totp',
    isActive: true,
    secret: 'totp-secret-placeholder',
    providerMetadata: null,
    label: 'Authenticator',
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
}

function buildContainer(em: EntityManager) {
  const registry = new MfaProviderRegistry()
  const emailProvider = new OtpEmailProvider()
  registry.register(createMfaProviderSetup(new TotpProvider()))
  registry.register(createMfaProviderSetup(emailProvider))
  const mfaService = new MfaService(em, registry)
  const mfaEnforcementService = new MfaEnforcementService(em)
  const mfaVerificationService = new MfaVerificationService(
    em,
    registry,
    mfaService,
    mfaEnforcementService,
  )
  const rbacService = {
    userHasAllFeatures: async (_userId: string, required: string[]) => employeeCanManageMfa(required),
  }
  return {
    resolve(name: string) {
      if (name === 'em') return em
      if (name === 'mfaService') return mfaService
      if (name === 'mfaVerificationService') return mfaVerificationService
      if (name === 'mfaEnforcementService') return mfaEnforcementService
      if (name === 'rbacService') return rbacService
      throw new Error(`[internal] Unexpected service ${name}`)
    },
  }
}

async function readCapturedEmails(): Promise<Array<{ to: string; text: string }>> {
  const capturePath = process.env.OM_TEST_EMAIL_CAPTURE_PATH
  if (!capturePath) return []
  try {
    const raw = await readFile(capturePath, 'utf8')
    return raw.split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as { to: string; text: string })
  } catch {
    return []
  }
}

function codeDeliveredTo(messages: Array<{ to: string; text: string }>, address: string): string | null {
  const delivered = messages.filter((message) => message.to === address)
  for (const message of delivered.reverse()) {
    const match = message.text.match(/\b\d{6}\b/)
    if (match) return match[0]
  }
  return null
}

function attackerEmailFactorActive(em: EntityManager & { rows: (entity: Function) => Row[] }): boolean {
  return em.rows(UserMfaMethod).some((method) => (
    method.userId === USER_ID
    && method.type === 'otp_email'
    && method.isActive === true
    && (method.deletedAt === null || method.deletedAt === undefined)
    && method.providerMetadata !== null
    && typeof method.providerMetadata === 'object'
    && (method.providerMetadata as { email?: unknown }).email === ATTACKER_EMAIL
  ))
}

async function issueLoginToken(container: { resolve: (name: string) => unknown }): Promise<{
  pendingToken: string
  challengeId: string
}> {
  const loginToken = signJwt({
    sub: USER_ID,
    sid: SESSION_ID,
    tenantId: TENANT_ID,
    orgId: ORGANIZATION_ID,
    email: ACCOUNT_EMAIL,
    roles: ['employee'],
  })
  const loginInterceptor = interceptors.find((interceptor) => interceptor.id === 'security.auth.login.mfa-challenge')
  if (!loginInterceptor?.after) {
    throw new Error('[internal] login MFA interceptor is missing')
  }
  const hookResult = await loginInterceptor.after(
    {
      method: 'POST',
      url: 'https://example.test/api/auth/login',
      body: {},
      headers: {},
    },
    {
      statusCode: 200,
      body: { ok: true, token: loginToken, redirect: '/backend' },
      headers: {},
    },
    {
      container,
      em: container.resolve('em'),
      userId: '',
      tenantId: '',
      organizationId: '',
    } as never,
  )
  const replaced = hookResult.replace ?? {}
  const pendingToken = typeof replaced.token === 'string' ? replaced.token : ''
  const challengeId = typeof replaced.challenge_id === 'string' ? replaced.challenge_id : ''
  return { pendingToken, challengeId }
}

function authorizedRequest(path: string, token: string, body?: Record<string, unknown>): Request {
  return new Request(`https://example.test${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
}

async function completedVerifiedLogin(response: Response): Promise<boolean> {
  if (response.status !== 200) return false
  const body = await response.json() as { ok?: unknown; token?: unknown }
  if (body.ok !== true || typeof body.token !== 'string') return false
  const claims = verifyJwt(body.token)
  if (!claims || claims.mfa_verified !== true || claims.mfa_pending !== false) return false
  const setCookie = response.headers.get('set-cookie') ?? ''
  return setCookie.includes('auth_token=')
}

describe('unverified email MFA enrollment', () => {
  let captureDir = ''

  beforeEach(async () => {
    captureDir = await mkdtemp(join(tmpdir(), 'om-mfa-email-'))
    process.env.OM_TEST_EMAIL_CAPTURE_PATH = join(captureDir, 'emails.jsonl')
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    process.env.OM_TEST_MODE = 'true'
    process.env.OM_SECURITY_MFA_EMERGENCY_BYPASS = 'false'
    const em = createMemoryEm()
    seedStaffAccount(em)
    requestContainer = buildContainer(em)
  })

  afterEach(async () => {
    requestContainer = null
    if (captureDir) await rm(captureDir, { recursive: true, force: true })
  })

  test('a pending MFA login cannot activate an attacker inbox and finish sign-in without mailbox proof', async () => {
    const em = requestContainer!.resolve('em') as EntityManager & { rows: (entity: Function) => Row[] }
    const { pendingToken, challengeId } = await issueLoginToken(requestContainer!)
    const pendingClaims = pendingToken ? verifyJwt(pendingToken) : null

    const setupResponse = await beginMfaSetup(
      authorizedRequest('/api/security/mfa/provider/otp_email', pendingToken, { email: ATTACKER_EMAIL }),
      { params: Promise.resolve({ providername: 'otp_email' }) },
    )
    const setupBody = await setupResponse.json() as { setupId?: string }
    const confirmResponse = await confirmMfaSetup(
      new Request('https://example.test/api/security/mfa/provider/otp_email', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${pendingToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ setupId: setupBody.setupId, payload: {} }),
      }),
      { params: Promise.resolve({ providername: 'otp_email' }) },
    )
    await confirmResponse.arrayBuffer()

    const prepareResponse = await prepareMfaChallenge(
      authorizedRequest('/api/security/mfa/prepare', pendingToken, {
        challengeId,
        methodType: 'otp_email',
      }),
    )
    const prepareBody = await prepareResponse.json() as { clientData?: { code?: unknown } }
    const mailed = await readCapturedEmails()
    const mailedCode = codeDeliveredTo(mailed, ATTACKER_EMAIL)
    const exposedCode = typeof prepareBody.clientData?.code === 'string' ? prepareBody.clientData.code : null
    const code = mailedCode ?? (mailed.some((message) => message.to === ATTACKER_EMAIL) ? exposedCode : null)
    const verifyResponse = await verifyMfaChallenge(
      authorizedRequest('/api/security/mfa/verify', pendingToken, {
        challengeId,
        methodType: 'otp_email',
        payload: code ? { code } : {},
      }),
    )

    expect({
      pendingLogin: pendingClaims?.mfa_pending === true && pendingClaims.mfa_verified === false,
      attackerFactorActive: attackerEmailFactorActive(em),
      verifiedLoginCompleted: await completedVerifiedLogin(verifyResponse),
    }).toEqual({
      pendingLogin: true,
      attackerFactorActive: false,
      verifiedLoginCompleted: false,
    })
  })

  test('confirmation cannot retarget email MFA onto an address that did not receive the proof', async () => {
    const em = requestContainer!.resolve('em') as EntityManager & { rows: (entity: Function) => Row[] }
    const { pendingToken } = await issueLoginToken(requestContainer!)

    const setupResponse = await beginMfaSetup(
      authorizedRequest('/api/security/mfa/provider/otp_email', pendingToken, {}),
      { params: Promise.resolve({ providername: 'otp_email' }) },
    )
    const setupBody = await setupResponse.json() as { setupId?: string }
    const messagesBeforeConfirm = await readCapturedEmails()
    const proofForAccount = codeDeliveredTo(messagesBeforeConfirm, ACCOUNT_EMAIL)
    const confirmResponse = await confirmMfaSetup(
      new Request('https://example.test/api/security/mfa/provider/otp_email', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${pendingToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          setupId: setupBody.setupId,
          payload: {
            email: ATTACKER_EMAIL,
            ...(proofForAccount ? { code: proofForAccount } : {}),
          },
        }),
      }),
      { params: Promise.resolve({ providername: 'otp_email' }) },
    )
    await confirmResponse.arrayBuffer()

    expect(attackerEmailFactorActive(em)).toBe(false)
  })

  test('an already verified session still cannot activate an email factor that was not proven', async () => {
    const em = requestContainer!.resolve('em') as EntityManager & { rows: (entity: Function) => Row[] }
    const verifiedToken = signJwt({
      sub: USER_ID,
      sid: SESSION_ID,
      tenantId: TENANT_ID,
      orgId: ORGANIZATION_ID,
      email: ACCOUNT_EMAIL,
      roles: ['employee'],
      mfa_pending: false,
      mfa_verified: true,
      mfa_methods: ['totp'],
    })

    const setupResponse = await beginMfaSetup(
      authorizedRequest('/api/security/mfa/provider/otp_email', verifiedToken, { email: ATTACKER_EMAIL }),
      { params: Promise.resolve({ providername: 'otp_email' }) },
    )
    const setupBody = await setupResponse.json() as { setupId?: string }
    const confirmResponse = await confirmMfaSetup(
      new Request('https://example.test/api/security/mfa/provider/otp_email', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${verifiedToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ setupId: setupBody.setupId, payload: {} }),
      }),
      { params: Promise.resolve({ providername: 'otp_email' }) },
    )
    await confirmResponse.arrayBuffer()

    expect(attackerEmailFactorActive(em)).toBe(false)
  })
})
