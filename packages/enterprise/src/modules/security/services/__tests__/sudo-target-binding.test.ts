import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { hash } from 'bcryptjs'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { ChallengeMethod, UserMfaMethod } from '../../data/entities'
import { MfaProviderRegistry } from '../../lib/mfa-provider-registry'
import { TotpProvider } from '../../lib/providers/TotpProvider'
import { registerSecuritySudoTargetEntries } from '../../lib/module-security-registry'
import { defaultSecurityModuleConfig } from '../../lib/security-config'
import { isSudoRequiredError, requireSudo } from '../../lib/sudo-middleware'
import { POST as initiateSudo } from '../../api/sudo/route'
import { POST as verifySudo } from '../../api/sudo/verify/route'
import { MfaEnforcementService } from '../MfaEnforcementService'
import { MfaService } from '../MfaService'
import { MfaVerificationService } from '../MfaVerificationService'
import { PasswordService } from '../PasswordService'
import { SudoChallengeService } from '../SudoChallengeService'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

const mockedFindUser = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const mockedGetAuth = getAuthFromRequest as jest.MockedFunction<typeof getAuthFromRequest>
const mockedCreateContainer = createRequestContainer as jest.MockedFunction<typeof createRequestContainer>

const PLACEHOLDER_PASSWORD = 'placeholder-password'
const USER_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const PASSWORD_TARGET = 'security.sudo.manage'
const MFA_RESET_TARGET = 'security.admin.mfa.reset'
const OTHER_MFA_TARGET = 'security.custom.privileged'

const KIND = Symbol('entity')

type Row = Record<string, unknown> & { id: string }

function createMemoryEm() {
  const rows: Row[] = []

  function matches(row: Row, query: Record<string, unknown>): boolean {
    for (const [key, expected] of Object.entries(query)) {
      if (key === '$or') {
        const predicates = expected as Array<Record<string, unknown>>
        if (!predicates.some((predicate) => matches(row, predicate))) return false
        continue
      }
      if (row[key] !== expected) return false
    }
    return true
  }

  const em = {
    create(entity: unknown, data: Record<string, unknown>) {
      const row = {
        ...data,
        id: typeof data.id === 'string' ? data.id : randomUUID(),
        deletedAt: 'deletedAt' in data ? data.deletedAt : null,
      } as Row
      Object.defineProperty(row, KIND, { value: entity })
      return row
    },
    persist(row: Row) {
      if (!rows.includes(row)) rows.push(row)
    },
    async flush() {
      return undefined
    },
    async find(entity: unknown, query: Record<string, unknown>) {
      return rows.filter((row) => row[KIND] === entity && matches(row, query))
    },
    async findOne(entity: unknown, query: Record<string, unknown>) {
      return rows.find((row) => row[KIND] === entity && matches(row, query)) ?? null
    },
    async nativeDelete() {
      return 0
    },
  }

  return {
    em: em as unknown as EntityManager,
    insert(entity: unknown, data: Record<string, unknown>) {
      const row = em.create(entity, data)
      em.persist(row)
      return row
    },
  }
}

function jsonRequest(url: string, body: unknown, headers?: Record<string, string>): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(headers ?? {}),
    },
    body: JSON.stringify(body),
  })
}

describe('sudo step-up target binding', () => {
  let passwordHash = ''
  let service: SudoChallengeService

  beforeAll(async () => {
    passwordHash = await hash(PLACEHOLDER_PASSWORD, 4)
  })

  beforeEach(async () => {
    jest.clearAllMocks()
    process.env.OM_SECURITY_SUDO_SECRET = 'placeholder-sudo-secret'
    process.env.OM_SECURITY_MFA_SETUP_SECRET = 'placeholder-mfa-setup-secret'
    delete process.env.AUTH_JWT_SECRET
    delete process.env.AUTH_SECRET
    delete process.env.JWT_SECRET
    registerSecuritySudoTargetEntries([])

    mockedFindUser.mockResolvedValue({
      id: USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      passwordHash,
      deletedAt: null,
    } as never)
    mockedGetAuth.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
    } as never)

    const memory = createMemoryEm()
    memory.insert(UserMfaMethod, {
      userId: USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      type: 'totp',
      isActive: true,
      deletedAt: null,
      secret: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const registry = new MfaProviderRegistry()
    registry.register(new TotpProvider(defaultSecurityModuleConfig, 'placeholder-mfa-setup-secret'))
    const mfaService = new MfaService(memory.em, registry, defaultSecurityModuleConfig)
    const enforcement = new MfaEnforcementService(memory.em)
    const mfaVerification = new MfaVerificationService(
      memory.em,
      registry,
      mfaService,
      enforcement,
      defaultSecurityModuleConfig,
    )
    service = new SudoChallengeService(
      memory.em,
      new PasswordService(memory.em),
      mfaService,
      mfaVerification,
      defaultSecurityModuleConfig,
    )

    mockedCreateContainer.mockImplementation(async () => ({
      resolve(key: string) {
        if (key === 'sudoChallengeService') return service
        throw new Error(`[internal] unexpected dependency ${String(key)}`)
      },
    }) as never)

    await service.createConfig({
      tenantId: TENANT_ID,
      organizationId: null,
      targetIdentifier: PASSWORD_TARGET,
      isEnabled: true,
      ttlSeconds: 300,
      challengeMethod: ChallengeMethod.PASSWORD,
    }, USER_ID)
  })

  async function issuedToken(initiatedFor: string, verifyAs: string, methodType: string): Promise<string | null> {
    const initiated = await initiateSudo(jsonRequest('https://example.test/api/security/sudo', {
      targetIdentifier: initiatedFor,
    }))
    expect(initiated.status).toBe(200)
    const initiatedBody = await initiated.json() as {
      required?: boolean
      method?: string
      sessionId?: string
    }
    expect(initiatedBody.required).toBe(true)
    expect(initiatedBody.method).toBe('password')

    const verified = await verifySudo(jsonRequest('https://example.test/api/security/sudo/verify', {
      sessionId: initiatedBody.sessionId,
      targetIdentifier: verifyAs,
      methodType,
      payload: { password: PLACEHOLDER_PASSWORD },
    }))
    if (verified.status !== 200) return null
    const verifiedBody = await verified.json() as { sudoToken?: unknown }
    return typeof verifiedBody.sudoToken === 'string' ? verifiedBody.sudoToken : null
  }

  async function sudoGateAccepts(targetIdentifier: string, token: string | null): Promise<boolean> {
    const headers = token ? { 'x-sudo-token': token } : undefined
    try {
      await requireSudo(
        jsonRequest(
          `https://example.test/api/security/protected/${targetIdentifier}`,
          { reason: 'placeholder' },
          headers,
        ),
        targetIdentifier,
      )
      return true
    } catch (error) {
      if (isSudoRequiredError(error)) return false
      throw error
    }
  }

  test('a completed password challenge authorizes only that password target', async () => {
    const resetProtection = await service.isProtected(MFA_RESET_TARGET, TENANT_ID, ORG_ID)
    expect(resetProtection.protected).toBe(true)
    expect(resetProtection.config?.challengeMethod).toBe(ChallengeMethod.AUTO)

    const mfaStart = await service.initiate(USER_ID, MFA_RESET_TARGET, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(mfaStart.method).toBe('mfa')

    const token = await issuedToken(PASSWORD_TARGET, PASSWORD_TARGET, 'password')
    await expect(sudoGateAccepts(PASSWORD_TARGET, token)).resolves.toBe(true)
    await expect(sudoGateAccepts(MFA_RESET_TARGET, token)).resolves.toBe(false)
  })

  test('a password challenge cannot authorize an auto target that resolves to MFA', async () => {
    const mfaStart = await service.initiate(USER_ID, MFA_RESET_TARGET, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(mfaStart.required).toBe(true)
    expect(mfaStart.method).toBe('mfa')

    const token = await issuedToken(PASSWORD_TARGET, MFA_RESET_TARGET, 'password')
    await expect(sudoGateAccepts(MFA_RESET_TARGET, token)).resolves.toBe(false)
  })

  test('a password challenge cannot authorize an explicit MFA target when the request names a different method', async () => {
    await service.createConfig({
      tenantId: TENANT_ID,
      organizationId: null,
      targetIdentifier: MFA_RESET_TARGET,
      isEnabled: true,
      ttlSeconds: 300,
      challengeMethod: ChallengeMethod.MFA,
    }, USER_ID)
    await service.createConfig({
      tenantId: TENANT_ID,
      organizationId: null,
      targetIdentifier: OTHER_MFA_TARGET,
      isEnabled: true,
      ttlSeconds: 300,
      challengeMethod: ChallengeMethod.MFA,
    }, USER_ID)

    const resetStart = await service.initiate(USER_ID, MFA_RESET_TARGET, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    const otherStart = await service.initiate(USER_ID, OTHER_MFA_TARGET, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(resetStart.method).toBe('mfa')
    expect(otherStart.method).toBe('mfa')

    const resetToken = await issuedToken(PASSWORD_TARGET, MFA_RESET_TARGET, 'totp')
    const otherToken = await issuedToken(PASSWORD_TARGET, OTHER_MFA_TARGET, 'password')
    await expect(sudoGateAccepts(MFA_RESET_TARGET, resetToken)).resolves.toBe(false)
    await expect(sudoGateAccepts(OTHER_MFA_TARGET, otherToken)).resolves.toBe(false)
  })

  test('verify still refuses the MFA target when the caller repeats the client target the route forwarded', async () => {
    const initiated = await service.initiate(USER_ID, PASSWORD_TARGET, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(initiated.method).toBe('password')
    expect(initiated.sessionId).toEqual(expect.any(String))

    let token: string | null = null
    try {
      const verified = await service.verify(
        initiated.sessionId!,
        'password',
        { password: PLACEHOLDER_PASSWORD },
        {
          expectedUserId: USER_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          targetIdentifier: MFA_RESET_TARGET,
        },
      )
      token = verified.sudoToken
    } catch (error) {
      if (!(error instanceof Error)) throw error
      token = null
    }

    await expect(sudoGateAccepts(MFA_RESET_TARGET, token)).resolves.toBe(false)
    if (token) {
      await expect(service.validateToken(token, MFA_RESET_TARGET, {
        expectedUserId: USER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })).resolves.toBe(false)
    }
  })
})
