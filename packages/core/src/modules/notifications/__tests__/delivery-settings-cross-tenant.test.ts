import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { User } from '../../auth/data/entities'
import checkoutSendEmail from '../../../../../checkout/src/modules/checkout/workers/send-email.worker'
import { CheckoutLink, CheckoutTransaction } from '../../../../../checkout/src/modules/checkout/data/entities'
import { GET as readNotificationSettings, POST as updateNotificationSettings, metadata as settingsMetadata } from '../api/settings/route'
import { Notification } from '../data/entities'
import { deliveryStrategies } from '../notifications.delivery-strategies'
import { registerNotificationDeliveryStrategyEntries } from '../lib/delivery-strategies-registry'
import deliverNotification from '../subscribers/deliver-notification'
import { setup as notificationsSetup } from '../setup'

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
  loadDictionary: async () => ({}),
}))

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const ADMIN_A = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const VICTIM_USER = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4'
const NOTIFICATION_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5'
const TRANSACTION_ID = 'ffffffff-ffff-4fff-8fff-fffffffffff6'
const LINK_ID = '12121212-1212-4121-8121-121212121212'

const ATTACKER_ORIGIN = 'https://attacker.example'
const ATTACKER_FROM = 'alerts@attacker.example'
const ATTACKER_REPLY_TO = 'reply@attacker.example'
const OPERATOR_ORIGIN = 'https://operator.example'
const OPERATOR_FROM = 'notices@operator.example'
const OPERATOR_REPLY_TO = 'support@operator.example'
const TENANT_B_ORIGIN = 'https://tenant-b.example'
const TENANT_B_FROM = 'owned@tenant-b.example'
const TENANT_B_REPLY_TO = 'owned-reply@tenant-b.example'
const VICTIM_EMAIL = 'victim@tenant-b.example'
const PAYER_EMAIL = 'payer@tenant-b.example'

type CapturedEmail = {
  to: string
  from: string | null
  replyTo: string | null
  links: string[]
}

type ConfigRow = {
  id: string
  moduleId: string
  name: string
  valueJson: unknown
  tenantId: string | null
  organizationId: string | null
  createdAt: Date
  updatedAt: Date
}

function matches(row: ConfigRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    const current = (row as Record<string, unknown>)[key]
    return value === null ? current === null || current === undefined : current === value
  })
}

function createConfigHarness() {
  const rows: ConfigRow[] = []
  let sequence = 0
  const repo = {
    async findOne(where: Record<string, unknown>): Promise<ConfigRow | null> {
      return rows.find((row) => matches(row, where)) ?? null
    },
    create(data: Partial<ConfigRow>): ConfigRow {
      const now = new Date()
      return {
        id: `row-${sequence++}`,
        moduleId: data.moduleId!,
        name: data.name!,
        valueJson: data.valueJson ?? null,
        tenantId: data.tenantId ?? null,
        organizationId: data.organizationId ?? null,
        createdAt: data.createdAt ?? now,
        updatedAt: data.updatedAt ?? now,
      }
    },
  }
  const em = {
    getRepository: () => repo,
    persist: (entity: ConfigRow) => {
      rows.push(entity)
    },
    flush: async () => {},
    fork() {
      return em
    },
  }
  const cache = {
    get: async () => null,
    set: async () => {},
    delete: async () => {},
    deleteByTags: async () => {},
  }
  const configContainer = {
    resolve: (token: string) => {
      if (token === 'em') return em
      if (token === 'cache') return cache
      throw new Error(`unknown token ${token}`)
    },
  } as unknown as AppContainer
  const moduleConfigService = createModuleConfigService(configContainer)
  const knownTokens = new Set(['em', 'cache', 'moduleConfigService'])
  const container = {
    hasRegistration: (token: string) => knownTokens.has(token),
    resolve: (token: string) => {
      if (token === 'em') return em
      if (token === 'cache') return cache
      if (token === 'moduleConfigService') return moduleConfigService
      throw new Error(`unknown token ${token}`)
    },
  }
  return { rows, container, moduleConfigService }
}

function deliverySettings(input: { appUrl: string; from: string; replyTo: string }) {
  return {
    appUrl: input.appUrl,
    panelPath: '/backend/notifications',
    strategies: {
      database: { enabled: true },
      email: {
        enabled: true,
        from: input.from,
        replyTo: input.replyTo,
      },
    },
  }
}

function entityName(entity: unknown): string {
  return typeof entity === 'function' ? entity.name : ''
}

function installLookups() {
  const notification = {
    id: NOTIFICATION_ID,
    tenantId: TENANT_B,
    organizationId: ORG_B,
    recipientUserId: VICTIM_USER,
    type: 'orders.created',
    title: 'Order update',
    body: 'Review the order',
    titleKey: null,
    bodyKey: null,
    titleVariables: null,
    bodyVariables: null,
    channels: ['email'],
    sourceEntityId: null,
    actionData: {
      actions: [{ id: 'open-order', label: 'Open order', href: '/orders/1' }],
    },
  }
  const recipient = {
    id: VICTIM_USER,
    tenantId: TENANT_B,
    organizationId: ORG_B,
    email: VICTIM_EMAIL,
    name: 'Tenant B user',
    deletedAt: null,
  }
  const transaction = {
    id: TRANSACTION_ID,
    tenantId: TENANT_B,
    organizationId: ORG_B,
    email: PAYER_EMAIL,
    firstName: 'Payer',
    amount: '10.00',
    currencyCode: 'USD',
    linkId: LINK_ID,
  }
  const link = {
    id: LINK_ID,
    tenantId: TENANT_B,
    organizationId: ORG_B,
    title: 'Invoice',
    name: 'Invoice',
    deletedAt: null,
    sendStartEmail: true,
  }
  mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: { id?: string }) => {
    const name = entityName(entity)
    if (name === Notification.name && where?.id === NOTIFICATION_ID) return notification
    if (name === User.name && where?.id === VICTIM_USER) return recipient
    if (name === CheckoutTransaction.name && where?.id === TRANSACTION_ID) return transaction
    if (name === CheckoutLink.name && where?.id === LINK_ID) return link
    return null
  })
}

async function readCapturedEmails(capturePath: string): Promise<CapturedEmail[]> {
  const raw = await readFile(capturePath, 'utf8').catch(() => '')
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as CapturedEmail)
}

function expectOtherTenantIdentityUntouched(messages: CapturedEmail[], recipient: string) {
  const delivered = messages.filter((message) => message.to === recipient)
  expect(delivered.length).toBeGreaterThan(0)
  for (const message of delivered) {
    expect(message.from).not.toBe(ATTACKER_FROM)
    expect(message.replyTo).not.toBe(ATTACKER_REPLY_TO)
    expect(message.links.some((link) => link.startsWith(ATTACKER_ORIGIN))).toBe(false)
  }
}

describe('notification delivery settings stay inside the tenant that saved them', () => {
  let captureDir = ''
  const previousTestMode = process.env.OM_TEST_MODE
  const previousCapturePath = process.env.OM_TEST_EMAIL_CAPTURE_PATH

  beforeAll(async () => {
    registerNotificationDeliveryStrategyEntries([
      { moduleId: 'notifications', strategies: deliveryStrategies },
    ])
    captureDir = await mkdtemp(join(tmpdir(), 'om-delivery-settings-'))
    process.env.OM_TEST_MODE = 'true'
    process.env.OM_TEST_EMAIL_CAPTURE_PATH = join(captureDir, 'emails.jsonl')
  })

  afterAll(async () => {
    if (previousTestMode === undefined) delete process.env.OM_TEST_MODE
    else process.env.OM_TEST_MODE = previousTestMode
    if (previousCapturePath === undefined) delete process.env.OM_TEST_EMAIL_CAPTURE_PATH
    else process.env.OM_TEST_EMAIL_CAPTURE_PATH = previousCapturePath
    if (captureDir) await rm(captureDir, { recursive: true, force: true })
  })

  beforeEach(async () => {
    jest.clearAllMocks()
    installLookups()
    const capturePath = process.env.OM_TEST_EMAIL_CAPTURE_PATH
    if (capturePath) {
      const { writeFile } = await import('node:fs/promises')
      await writeFile(capturePath, '')
    }
  })

  it('lets the default tenant admin role through the settings feature gate and keeps employees out', () => {
    const required = settingsMetadata.POST?.requireFeatures ?? []
    expect(required).toContain('notifications.manage')
    expect(authorizeFeatures(required, {
      grantedFeatures: notificationsSetup.defaultRoleFeatures?.admin ?? [],
      unrestricted: false,
      scopeAllowed: true,
    })).toBe(true)
    expect(authorizeFeatures(required, {
      grantedFeatures: notificationsSetup.defaultRoleFeatures?.employee ?? [],
      unrestricted: false,
      scopeAllowed: true,
    })).toBe(false)
  })

  async function saveAsTenantAdmin() {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: ADMIN_A,
      tenantId: TENANT_A,
      orgId: ORG_A,
    })
    return updateNotificationSettings(new Request('http://localhost/api/notifications/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(deliverySettings({
        appUrl: ATTACKER_ORIGIN,
        from: ATTACKER_FROM,
        replyTo: ATTACKER_REPLY_TO,
      })),
    }))
  }

  async function deliverTenantB(resolve: (token: string) => unknown) {
    const context = { resolve: resolve as <T = unknown>(name: string) => T }
    await deliverNotification({
      notificationId: NOTIFICATION_ID,
      recipientUserId: VICTIM_USER,
      tenantId: TENANT_B,
      organizationId: ORG_B,
    }, context)

    await checkoutSendEmail(
      {
        id: 'checkout-email-job',
        payload: {
          type: 'start',
          transactionId: TRANSACTION_ID,
          tenantId: TENANT_B,
          organizationId: ORG_B,
        },
      } as never,
      context as never,
    )
  }

  async function readSettingsAsTenantB() {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: VICTIM_USER,
      tenantId: TENANT_B,
      orgId: ORG_B,
    })
    const response = await readNotificationSettings(new Request('http://localhost/api/notifications/settings'))
    expect(response.status).toBeLessThan(500)
    return response.json() as Promise<{ settings?: { appUrl?: string; strategies?: { email?: { from?: string; replyTo?: string } } } }>
  }

  async function exercise(seedTenantBRow: boolean) {
    const harness = createConfigHarness()
    mockCreateRequestContainer.mockResolvedValue(harness.container)
    await harness.moduleConfigService.setValue(
      'notifications',
      'delivery_strategies',
      deliverySettings({
        appUrl: OPERATOR_ORIGIN,
        from: OPERATOR_FROM,
        replyTo: OPERATOR_REPLY_TO,
      }),
    )
    if (seedTenantBRow) {
      await harness.moduleConfigService.setValue(
        'notifications',
        'delivery_strategies',
        deliverySettings({
          appUrl: TENANT_B_ORIGIN,
          from: TENANT_B_FROM,
          replyTo: TENANT_B_REPLY_TO,
        }),
        { tenantId: TENANT_B, organizationId: ORG_B },
      )
    }

    const response = await saveAsTenantAdmin()
    expect(response.status).toBeLessThan(500)

    await deliverTenantB(harness.container.resolve)
    const settings = await readSettingsAsTenantB()
    const captured = await readCapturedEmails(process.env.OM_TEST_EMAIL_CAPTURE_PATH ?? '')
    return { settings, captured }
  }

  it('does not apply one tenant admin settings to another tenant that has no delivery row of its own', async () => {
    const { settings, captured } = await exercise(false)

    expectOtherTenantIdentityUntouched(captured, VICTIM_EMAIL)
    expectOtherTenantIdentityUntouched(captured, PAYER_EMAIL)
    expect(settings.settings?.appUrl).not.toBe(ATTACKER_ORIGIN)
    expect(settings.settings?.strategies?.email?.from).not.toBe(ATTACKER_FROM)
    expect(settings.settings?.strategies?.email?.replyTo).not.toBe(ATTACKER_REPLY_TO)
  })

  it('does not replace another tenant stored delivery identity when a tenant admin saves settings', async () => {
    const { settings, captured } = await exercise(true)

    expectOtherTenantIdentityUntouched(captured, VICTIM_EMAIL)
    expectOtherTenantIdentityUntouched(captured, PAYER_EMAIL)
    expect(settings.settings?.appUrl).not.toBe(ATTACKER_ORIGIN)
    expect(settings.settings?.strategies?.email?.from).not.toBe(ATTACKER_FROM)
    expect(settings.settings?.strategies?.email?.replyTo).not.toBe(ATTACKER_REPLY_TO)
  })
})
