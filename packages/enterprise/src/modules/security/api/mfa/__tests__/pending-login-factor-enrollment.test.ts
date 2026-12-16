import { createHash, createSign, generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from 'node:crypto'
import { isoCBOR } from '@simplewebauthn/server/helpers'
import { Secret, TOTP } from 'otpauth'
import { verifyJwt, signJwt } from '@open-mercato/shared/lib/auth/jwt'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { MfaChallenge, UserMfaMethod } from '../../../data/entities'
import { interceptors } from '../../../api/interceptors'
import { defaultSecurityModuleConfig } from '../../../lib/security-config'
import { MfaProviderRegistry } from '../../../lib/mfa-provider-registry'
import { createMfaProviderSetup } from '../../../lib/mfa-provider-interface'
import { PasskeyProvider } from '../../../lib/providers/PasskeyProvider'
import { TotpProvider } from '../../../lib/providers/TotpProvider'
import { MfaEnforcementService } from '../../../services/MfaEnforcementService'
import { MfaService } from '../../../services/MfaService'
import { MfaVerificationService } from '../../../services/MfaVerificationService'
import { POST as prepareChallenge } from '../prepare/route'
import { PUT as confirmProvider, POST as startProvider } from '../provider/[providername]/route'
import { POST as verifyChallenge } from '../verify/route'

const STAFF_USER_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const SESSION_ID = '44444444-4444-4444-8444-444444444444'
const JWT_SECRET_PLACEHOLDER = 'test-secret'
const SETUP_TOKEN_SECRET = 'test-mfa-setup-secret'
const ORIGIN = defaultSecurityModuleConfig.webauthn.expectedOrigins[0]
const RP_ID = defaultSecurityModuleConfig.webauthn.rpId
const API_ORIGIN = ORIGIN

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (_em: unknown, _entity: unknown, where: { id?: string }) => {
    if (where?.id !== STAFF_USER_ID) return null
    return {
      id: STAFF_USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      email: 'staff@example.com',
      deletedAt: null,
      isConfirmed: true,
    }
  }),
}))

const harness: { container: ReturnType<typeof buildContainer> | null } = { container: null }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => {
    if (!harness.container) {
      throw new Error('[internal] Test request container was not installed')
    }
    return harness.container
  },
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async (req: Request) => {
    const header = req.headers.get('authorization') ?? ''
    if (!header.toLowerCase().startsWith('bearer ')) return null
    const payload = verifyJwt(header.slice(7).trim())
    if (!payload || typeof payload.sub !== 'string' || payload.sub.length === 0) return null
    return {
      ...payload,
      sub: payload.sub,
      tenantId: typeof payload.tenantId === 'string' ? payload.tenantId : null,
      orgId: typeof payload.orgId === 'string' ? payload.orgId : null,
      roles: Array.isArray(payload.roles) ? payload.roles : [],
      isSuperAdmin: false,
    }
  },
}))

type StoredRow = Record<string, unknown> & { id: string }

type MemoryEntityManager = {
  create: (entity: { name: string }, data: Record<string, unknown>) => StoredRow
  persist: (row: StoredRow) => void
  flush: () => Promise<void>
  find: (
    entity: { name: string },
    query: Record<string, unknown>,
    options?: { orderBy?: Record<string, 'asc' | 'desc'> },
  ) => Promise<StoredRow[]>
  findOne: (
    entity: { name: string },
    query: Record<string, unknown>,
  ) => Promise<StoredRow | null>
  getConnection: () => { execute: (sql: string, params: unknown[]) => Promise<Array<{ attempts: number }>> }
  rowsFor: (entityName: string) => StoredRow[]
}

function matches(row: StoredRow, query: Record<string, unknown>): boolean {
  return Object.entries(query).every(([key, expected]) => {
    if (expected && typeof expected === 'object' && '$in' in (expected as Record<string, unknown>)) {
      const values = (expected as { $in: unknown[] }).$in
      return values.includes(row[key])
    }
    return row[key] === expected
  })
}

function createMemoryEntityManager(): MemoryEntityManager {
  const tables = new Map<string, StoredRow[]>()
  const table = (name: string) => {
    const existing = tables.get(name)
    if (existing) return existing
    const created: StoredRow[] = []
    tables.set(name, created)
    return created
  }

  return {
    create(entity, data) {
      const row: StoredRow = {
        id: randomUUID(),
        deletedAt: null,
        ...data,
      }
      table(entity.name).push(row)
      return row
    },
    persist() {},
    async flush() {},
    async find(entity, query, options) {
      const rows = table(entity.name).filter((row) => matches(row, query))
      const orderBy = options?.orderBy
      if (!orderBy) return rows
      const [field, direction] = Object.entries(orderBy)[0] ?? []
      if (!field) return rows
      return [...rows].sort((left, right) => {
        const leftValue = left[field]
        const rightValue = right[field]
        const leftTime = leftValue instanceof Date ? leftValue.getTime() : Number(leftValue)
        const rightTime = rightValue instanceof Date ? rightValue.getTime() : Number(rightValue)
        return direction === 'desc' ? rightTime - leftTime : leftTime - rightTime
      })
    },
    async findOne(entity, query) {
      return table(entity.name).find((row) => matches(row, query)) ?? null
    },
    getConnection() {
      return {
        async execute(sql: string, params: unknown[]) {
          if (!sql.includes('mfa_challenges')) return []
          const challengeId = String(params[0])
          const challenge = table(MfaChallenge.name).find((row) => row.id === challengeId)
          if (!challenge) return []
          const nextAttempts = Number(challenge.attempts ?? 0) + 1
          challenge.attempts = nextAttempts
          return [{ attempts: nextAttempts }]
        },
      }
    },
    rowsFor(entityName) {
      return table(entityName)
    },
  }
}

function buildContainer(services: {
  mfaService: MfaService
  mfaVerificationService: MfaVerificationService
  mfaEnforcementService: MfaEnforcementService
}) {
  return {
    resolve(name: string) {
      if (name === 'mfaService') return services.mfaService
      if (name === 'mfaVerificationService') return services.mfaVerificationService
      if (name === 'mfaEnforcementService') return services.mfaEnforcementService
      if (name === 'rbacService') {
        return {
          async userHasAllFeatures(_userId: string, features: string[]) {
            return features.every((feature) => feature === 'security.mfa.manage')
          },
        }
      }
      throw new Error(`[internal] Unexpected test service: ${name}`)
    },
  }
}

function createServices(em: MemoryEntityManager) {
  const passkey = new PasskeyProvider(defaultSecurityModuleConfig, SETUP_TOKEN_SECRET)
  const totp = new TotpProvider(defaultSecurityModuleConfig, SETUP_TOKEN_SECRET)
  const registry = new MfaProviderRegistry()
  registry.register(createMfaProviderSetup(totp))
  registry.register(createMfaProviderSetup(passkey))
  const mfaService = new MfaService(em as never, registry, defaultSecurityModuleConfig)
  const mfaEnforcementService = new MfaEnforcementService(em as never)
  const mfaVerificationService = new MfaVerificationService(
    em as never,
    registry,
    mfaService,
    mfaEnforcementService,
    defaultSecurityModuleConfig,
  )
  return { mfaService, mfaVerificationService, mfaEnforcementService, passkey, totp }
}

function seedActiveMethod(em: MemoryEntityManager, type: 'totp' | 'passkey') {
  em.create(UserMfaMethod, {
    userId: STAFF_USER_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    type,
    isActive: true,
    secret: null,
    providerMetadata: type === 'passkey'
      ? { credentialId: 'victim-credential', credentialPublicKey: 'victim-key', counter: 0 }
      : {},
    label: 'Existing factor',
    createdAt: new Date(Date.now() - 60_000),
    updatedAt: new Date(Date.now() - 60_000),
    deletedAt: null,
  })
}

async function issuePendingLogin(mfaVerificationService: MfaVerificationService) {
  const loginToken = signJwt({
    sub: STAFF_USER_ID,
    sid: SESSION_ID,
    tenantId: TENANT_ID,
    orgId: ORG_ID,
    email: 'staff@example.com',
    roles: ['employee'],
  })
  const interceptor = interceptors.find((item) => item.id === 'security.auth.login.mfa-challenge')
  if (!interceptor?.after) throw new Error('[internal] Login MFA interceptor is missing')
  const rewritten = await interceptor.after(
    { method: 'POST', url: `${API_ORIGIN}/api/auth/login`, headers: {} },
    { statusCode: 200, body: { ok: true, token: loginToken, redirect: '/backend' }, headers: {} },
    {
      userId: '',
      organizationId: '',
      tenantId: '',
      em: {} as never,
      container: {
        resolve(name: string) {
          if (name === 'mfaVerificationService') return mfaVerificationService
          throw new Error(`[internal] Unexpected interceptor service: ${name}`)
        },
      },
    },
  )
  const replacement = rewritten.replace
  if (!replacement || typeof replacement.token !== 'string' || typeof replacement.challenge_id !== 'string') {
    throw new Error('[internal] Login did not produce a pending MFA challenge')
  }
  return {
    token: replacement.token,
    challengeId: replacement.challenge_id,
    claims: verifyJwt(replacement.token),
  }
}

function authorizedRequest(path: string, token: string, method: string, body: Record<string, unknown>) {
  return new Request(`${API_ORIGIN}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  })
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const parsed = await response.json()
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function sessionIsVerified(token: string | null): boolean {
  if (!token) return false
  const claims = verifyJwt(token)
  return claims?.mfa_verified === true && claims.mfa_pending !== true && claims.sub === STAFF_USER_ID
}

async function readVerifiedSession(response: Response, body: Record<string, unknown>): Promise<boolean> {
  const bodyToken = typeof body.token === 'string' ? body.token : null
  const cookie = response.headers.get('set-cookie') ?? ''
  const cookieMatch = cookie.match(/auth_token=([^;]+)/)
  const cookieToken = cookieMatch ? decodeURIComponent(cookieMatch[1]) : null
  return sessionIsVerified(bodyToken) || sessionIsVerified(cookieToken)
}

function attackerFactorActive(em: MemoryEntityManager, type: string, credentialId?: string): boolean {
  return em.rowsFor(UserMfaMethod.name).some((row) => {
    if (row.userId !== STAFF_USER_ID || row.isActive !== true || row.deletedAt !== null || row.type !== type) {
      return false
    }
    if (row.label === 'Existing factor') return false
    if (!credentialId) return true
    const metadata = row.providerMetadata
    if (!metadata || typeof metadata !== 'object') return false
    return (metadata as { credentialId?: unknown }).credentialId === credentialId
  })
}

type SoftwareKey = {
  credentialId: string
  cosePublicKey: string
  signAssertion: (challenge: string) => Record<string, unknown>
  registrationResponse: (challenge: string) => Record<string, unknown>
}

function encodeCosePublicKey(publicKey: KeyObject): Uint8Array {
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string }
  return isoCBOR.encode(new Map<number, number | Uint8Array>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, new Uint8Array(Buffer.from(jwk.x, 'base64url'))],
    [-3, new Uint8Array(Buffer.from(jwk.y, 'base64url'))],
  ]))
}

function createSoftwareKey(): SoftwareKey {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const credentialBytes = randomBytes(16)
  const credentialId = Buffer.from(credentialBytes).toString('base64url')
  const cosePublicKey = encodeCosePublicKey(publicKey)

  const signAssertion = (challenge: string) => {
    const clientDataJSON = Buffer.from(JSON.stringify({
      type: 'webauthn.get',
      challenge,
      origin: ORIGIN,
      crossOrigin: false,
    }))
    const authenticatorData = Buffer.concat([
      createHash('sha256').update(RP_ID).digest(),
      Buffer.from([0x05]),
      Buffer.from([0, 0, 0, 1]),
    ])
    const signature = createSign('sha256')
      .update(Buffer.concat([authenticatorData, createHash('sha256').update(clientDataJSON).digest()]))
      .sign(privateKey)
    return {
      id: credentialId,
      rawId: credentialId,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        authenticatorData: authenticatorData.toString('base64url'),
        signature: signature.toString('base64url'),
      },
    }
  }

  const registrationResponse = (challenge: string) => {
    const clientDataJSON = Buffer.from(JSON.stringify({
      type: 'webauthn.create',
      challenge,
      origin: ORIGIN,
      crossOrigin: false,
    }))
    const credentialIdLength = Buffer.alloc(2)
    credentialIdLength.writeUInt16BE(credentialBytes.length)
    const authData = Buffer.concat([
      createHash('sha256').update(RP_ID).digest(),
      Buffer.from([0x45]),
      Buffer.alloc(4),
      Buffer.alloc(16),
      credentialIdLength,
      credentialBytes,
      Buffer.from(cosePublicKey),
    ])
    const attestationObject = Buffer.from(isoCBOR.encode(new Map<string, unknown>([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', new Uint8Array(authData)],
    ])))
    return {
      id: credentialId,
      rawId: credentialId,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        attestationObject: attestationObject.toString('base64url'),
      },
    }
  }

  return {
    credentialId,
    cosePublicKey: Buffer.from(cosePublicKey).toString('base64url'),
    signAssertion,
    registrationResponse,
  }
}

async function finishPasskeyLogin(
  pending: { token: string; challengeId: string },
  key: SoftwareKey,
) {
  const prepared = await prepareChallenge(authorizedRequest(
    '/api/security/mfa/prepare',
    pending.token,
    'POST',
    { challengeId: pending.challengeId, methodType: 'passkey' },
  ))
  const preparedBody = await readJson(prepared)
  const challenge = preparedBody.clientData && typeof preparedBody.clientData === 'object'
    ? (preparedBody.clientData as { challenge?: unknown }).challenge
    : null
  if (prepared.status !== 200 || typeof challenge !== 'string') {
    return { verifiedSession: false, prepareStatus: prepared.status }
  }
  const verified = await verifyChallenge(authorizedRequest(
    '/api/security/mfa/verify',
    pending.token,
    'POST',
    {
      challengeId: pending.challengeId,
      methodType: 'passkey',
      payload: { response: key.signAssertion(challenge) },
    },
  ))
  const verifiedBody = await readJson(verified)
  return {
    verifiedSession: await readVerifiedSession(verified, verifiedBody),
    prepareStatus: prepared.status,
    verifyStatus: verified.status,
  }
}

describe('pending MFA login cannot enroll a caller-controlled factor', () => {
  beforeEach(() => {
    process.env.JWT_SECRET = JWT_SECRET_PLACEHOLDER
    delete process.env.OM_SECURITY_MFA_EMERGENCY_BYPASS
    delete process.env.OM_SECURITY_WEBAUTHN_RP_ID
    delete process.env.OM_SECURITY_WEBAUTHN_ORIGIN
    delete process.env.OM_SECURITY_WEBAUTHN_ORIGINS
    jest.mocked(findOneWithDecryption).mockClear()
  })

  test('a password-only pending login cannot activate a self-supplied passkey and receive a verified session', async () => {
    const em = createMemoryEntityManager()
    const services = createServices(em)
    harness.container = buildContainer(services)
    seedActiveMethod(em, 'totp')
    const pending = await issuePendingLogin(services.mfaVerificationService)
    expect(pending.claims).toMatchObject({ sub: STAFF_USER_ID, mfa_pending: true, mfa_verified: false })

    const key = createSoftwareKey()
    const started = await startProvider(authorizedRequest(
      '/api/security/mfa/provider/passkey',
      pending.token,
      'POST',
      { label: 'Attacker passkey' },
    ), { params: Promise.resolve({ providername: 'passkey' }) })
    const startedBody = await readJson(started)
    const setupChallenge = startedBody.clientData && typeof startedBody.clientData === 'object'
      ? (startedBody.clientData as { challenge?: unknown }).challenge
      : null
    const confirmed = typeof startedBody.setupId === 'string' && typeof setupChallenge === 'string'
      ? await confirmProvider(authorizedRequest(
        '/api/security/mfa/provider/passkey',
        pending.token,
        'PUT',
        {
          setupId: startedBody.setupId,
          payload: {
            credentialId: key.credentialId,
            publicKey: key.cosePublicKey,
            challenge: setupChallenge,
            label: 'Attacker passkey',
          },
        },
      ), { params: Promise.resolve({ providername: 'passkey' }) })
      : null
    const login = confirmed?.status === 200
      ? await finishPasskeyLogin(pending, key)
      : { verifiedSession: false }

    expect({
      verifiedSession: login.verifiedSession,
      attackerFactorActive: attackerFactorActive(em, 'passkey', key.credentialId),
    }).toEqual({
      verifiedSession: false,
      attackerFactorActive: false,
    })
  })

  test('a password-only pending login cannot finish a real passkey registration and receive a verified session', async () => {
    const em = createMemoryEntityManager()
    const services = createServices(em)
    harness.container = buildContainer(services)
    seedActiveMethod(em, 'totp')
    const pending = await issuePendingLogin(services.mfaVerificationService)
    const key = createSoftwareKey()

    const started = await startProvider(authorizedRequest(
      '/api/security/mfa/provider/passkey',
      pending.token,
      'POST',
      { label: 'Attacker passkey' },
    ), { params: Promise.resolve({ providername: 'passkey' }) })
    const startedBody = await readJson(started)
    const setupChallenge = startedBody.clientData && typeof startedBody.clientData === 'object'
      ? (startedBody.clientData as { challenge?: unknown }).challenge
      : null
    const confirmed = typeof startedBody.setupId === 'string' && typeof setupChallenge === 'string'
      ? await confirmProvider(authorizedRequest(
        '/api/security/mfa/provider/passkey',
        pending.token,
        'PUT',
        {
          setupId: startedBody.setupId,
          payload: {
            response: key.registrationResponse(setupChallenge),
            label: 'Attacker passkey',
          },
        },
      ), { params: Promise.resolve({ providername: 'passkey' }) })
      : null
    const login = confirmed?.status === 200
      ? await finishPasskeyLogin(pending, key)
      : { verifiedSession: false }

    expect({
      verifiedSession: login.verifiedSession,
      attackerFactorActive: attackerFactorActive(em, 'passkey', key.credentialId),
    }).toEqual({
      verifiedSession: false,
      attackerFactorActive: false,
    })
  })

  test('a password-only pending login cannot enroll the disclosed authenticator secret and receive a verified session', async () => {
    const em = createMemoryEntityManager()
    const services = createServices(em)
    harness.container = buildContainer(services)
    seedActiveMethod(em, 'passkey')
    const pending = await issuePendingLogin(services.mfaVerificationService)

    const started = await startProvider(authorizedRequest(
      '/api/security/mfa/provider/totp',
      pending.token,
      'POST',
      { label: 'Attacker authenticator' },
    ), { params: Promise.resolve({ providername: 'totp' }) })
    const startedBody = await readJson(started)
    const disclosedSecret = startedBody.clientData && typeof startedBody.clientData === 'object'
      ? (startedBody.clientData as { secret?: unknown }).secret
      : null
    const code = typeof disclosedSecret === 'string'
      ? new TOTP({
        secret: Secret.fromBase32(disclosedSecret),
        algorithm: 'SHA1',
        digits: defaultSecurityModuleConfig.totp.digits,
        period: defaultSecurityModuleConfig.totp.periodSeconds,
      }).generate()
      : null

    const confirmed = typeof startedBody.setupId === 'string' && code
      ? await confirmProvider(authorizedRequest(
        '/api/security/mfa/provider/totp',
        pending.token,
        'PUT',
        { setupId: startedBody.setupId, payload: { code, label: 'Attacker authenticator' } },
      ), { params: Promise.resolve({ providername: 'totp' }) })
      : null

    let verifiedSession = false
    if (confirmed?.status === 200 && code) {
      await prepareChallenge(authorizedRequest(
        '/api/security/mfa/prepare',
        pending.token,
        'POST',
        { challengeId: pending.challengeId, methodType: 'totp' },
      ))
      const verified = await verifyChallenge(authorizedRequest(
        '/api/security/mfa/verify',
        pending.token,
        'POST',
        { challengeId: pending.challengeId, methodType: 'totp', payload: { code } },
      ))
      verifiedSession = await readVerifiedSession(verified, await readJson(verified))
    }

    expect({
      verifiedSession,
      attackerFactorActive: attackerFactorActive(em, 'totp'),
    }).toEqual({
      verifiedSession: false,
      attackerFactorActive: false,
    })
  })

  test('a mismatched passkey setup challenge does not activate the supplied credential', async () => {
    const em = createMemoryEntityManager()
    const services = createServices(em)
    harness.container = buildContainer(services)
    seedActiveMethod(em, 'totp')
    const pending = await issuePendingLogin(services.mfaVerificationService)
    const key = createSoftwareKey()
    const started = await startProvider(authorizedRequest(
      '/api/security/mfa/provider/passkey',
      pending.token,
      'POST',
      {},
    ), { params: Promise.resolve({ providername: 'passkey' }) })
    const startedBody = await readJson(started)

    await confirmProvider(authorizedRequest(
      '/api/security/mfa/provider/passkey',
      pending.token,
      'PUT',
      {
        setupId: startedBody.setupId,
        payload: {
          credentialId: key.credentialId,
          publicKey: key.cosePublicKey,
          challenge: 'not-the-setup-challenge',
        },
      },
    ), { params: Promise.resolve({ providername: 'passkey' }) })

    expect(attackerFactorActive(em, 'passkey', key.credentialId)).toBe(false)
  })
})
