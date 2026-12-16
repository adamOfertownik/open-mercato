/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { UniqueConstraintViolationException } from '@mikro-orm/core'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import {
  clearGatewayAdapters,
  registerGatewayAdapter,
  type GatewayAdapter,
} from '@open-mercato/shared/modules/payment_gateways/types'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { resolveStripeClient } from '../../../../../../gateway-stripe/src/modules/gateway_stripe/lib/client'
import { stripeAdapterV20231016 } from '../../../../../../gateway-stripe/src/modules/gateway_stripe/lib/adapters/v2023-10-16'
import { stripeAdapterV20241218 } from '../../../../../../gateway-stripe/src/modules/gateway_stripe/lib/adapters/v2024-12-18'
import { stripeAdapterV20250224Acacia } from '../../../../../../gateway-stripe/src/modules/gateway_stripe/lib/adapters/v2025-02-24.acacia'
import { checkRateLimit, getClientIp } from '@open-mercato/shared/lib/ratelimit/helpers'
import { CheckoutLink, CheckoutTransaction } from '../../../../../../checkout/src/modules/checkout/data/entities'
import { POST as submitCheckout } from '../../../../../../checkout/src/modules/checkout/api/pay/[slug]/submit/route'
import { GatewaySessionInitialization, GatewayTransaction } from '../../data/entities'
import { createPaymentGatewayService } from '../../lib/gateway-service'
import { setup } from '../../setup'
import { metadata as transactionsPageMetadata } from '../../backend/payment-gateways/page.meta'
import { GET as getTransactionDetail, metadata as transactionDetailMetadata } from '../transactions/[id]/route'

jest.mock('../../../../../../gateway-stripe/src/modules/gateway_stripe/lib/client', () => ({
  resolveStripeClient: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  checkRateLimit: jest.fn(),
  getClientIp: jest.fn(),
  RATE_LIMIT_FALLBACK_KEY: 'global',
  RATE_LIMIT_UNAVAILABLE_FALLBACK: 'Service temporarily unavailable. Please try again later.',
}))

const PROVIDER_CLIENT_SECRET = 'placeholder-client-secret'
const PROVIDER_PUBLISHABLE_KEY = 'placeholder-publishable-key'
const PROVIDER_CREDENTIAL = 'placeholder-provider-credential'
const PROVIDER_SESSION_ID = 'pi_placeholder_session'
const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const PAYMENT_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const LINK_ID = '55555555-5555-4555-8555-555555555555'
const CHECKOUT_TRANSACTION_ID = '66666666-6666-4666-8666-666666666666'
const DEK = Buffer.alloc(32, 7).toString('base64')

const stripeAdapters: Array<[string, GatewayAdapter]> = [
  ['2023-10-16', stripeAdapterV20231016],
  ['2024-12-18', stripeAdapterV20241218],
  ['2025-02-24.acacia', stripeAdapterV20250224Acacia],
]

type StoredRecord = Record<string, unknown> & { id: string }

type MemoryEm = {
  transactions: Map<string, StoredRecord>
  claims: Map<string, StoredRecord>
  fork: () => MemoryEm
  create: (entity: { name?: string }, data: Record<string, unknown>) => StoredRecord
  persist: (entity: StoredRecord) => { flush: () => Promise<void> }
  flush: () => Promise<void>
  transactional: (callback: (tx: MemoryEm) => Promise<unknown>) => Promise<unknown>
  nativeUpdate: (entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => Promise<number>
  findOne: (entity: unknown, where: Record<string, unknown>) => Promise<StoredRecord | null>
}

function claimKey(record: Record<string, unknown>): string {
  return [record.organizationId, record.tenantId, record.providerKey, record.operationKey].join(':')
}

function matches(record: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === '$or') {
      return (expected as Record<string, unknown>[]).some((branch) => matches(record, branch))
    }
    if (expected && typeof expected === 'object' && '$lt' in (expected as object)) {
      const actual = record[key]
      return actual instanceof Date && actual < (expected as { $lt: Date }).$lt
    }
    return record[key] === expected
  })
}

function makeMemoryEm(): MemoryEm {
  const transactions = new Map<string, StoredRecord>()
  const claims = new Map<string, StoredRecord>()
  const em: MemoryEm = {
    transactions,
    claims,
    fork: () => em,
    create(entity, data) {
      return { id: randomUUID(), __entity: entity.name, ...data }
    },
    persist(entity) {
      return {
        flush: async () => {
          if (typeof entity.operationKey === 'string' && 'claimToken' in entity) {
            const key = claimKey(entity)
            if (claims.has(key)) {
              throw new UniqueConstraintViolationException(new Error('duplicate payment-session claim'))
            }
            claims.set(key, entity)
            return
          }
          transactions.set(entity.id, entity)
        },
      }
    },
    async flush() {},
    async transactional(callback) {
      return callback(em)
    },
    async nativeUpdate(_entity, where, data) {
      for (const claim of claims.values()) {
        if (!matches(claim, where)) continue
        Object.assign(claim, data)
        return 1
      }
      return 0
    },
    async findOne(_entity, where) {
      for (const transaction of transactions.values()) {
        if (matches(transaction, where)) return transaction
      }
      return null
    },
  }
  return em
}

function employeeFeatures(): string[] {
  return [...(setup.defaultRoleFeatures?.employee ?? [])]
}

function paymentIntentCreate() {
  return jest.fn(async () => ({
    id: PROVIDER_SESSION_ID,
    client_secret: PROVIDER_CLIENT_SECRET,
    status: 'requires_payment_method',
    currency: 'usd',
  }))
}

function decryptStoredMetadata(value: unknown): string {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value)
  const stored = encryptWithAesGcm(serialized, DEK).value as string
  const service = new TenantDataEncryptionService({} as never) as unknown as {
    decryptFields: (
      obj: Record<string, unknown>,
      fields: { field: string }[],
      dek: { key: string },
    ) => Record<string, unknown>
  }
  const decrypted = service.decryptFields(
    { gateway_metadata: stored },
    [{ field: 'gateway_metadata' }],
    { key: DEK },
  )
  const plaintext = decrypted.gateway_metadata
  if (typeof plaintext !== 'string') {
    throw new Error('gateway metadata did not decrypt to the string shape the detail route reads')
  }
  return plaintext
}

function installLookup(em: MemoryEm): void {
  ;(findOneWithDecryption as jest.Mock).mockImplementation(
    async (_manager: unknown, entity: { name?: string }, where: Record<string, unknown>) => {
      const source = entity.name === GatewaySessionInitialization.name
        ? em.claims.values()
        : em.transactions.values()
      for (const record of source) {
        if (matches(record, where)) return record
      }
      return null
    },
  )
}

async function createStripeSession(
  em: MemoryEm,
  adapter: GatewayAdapter,
  version: string,
  idempotencyKey?: string,
): Promise<StoredRecord> {
  clearGatewayAdapters()
  registerGatewayAdapter(adapter, { version })
  ;(resolveStripeClient as jest.Mock).mockReturnValue({
    paymentIntents: { create: paymentIntentCreate() },
  })
  installLookup(em)
  const service = createPaymentGatewayService({
    em: em as never,
    integrationCredentialsService: {
      resolve: async () => ({
        secretKey: PROVIDER_CREDENTIAL,
        publishableKey: PROVIDER_PUBLISHABLE_KEY,
      }),
    } as never,
    integrationStateService: {
      resolveApiVersion: async () => version,
    } as never,
    integrationLogService: {
      write: async () => undefined,
      query: async () => ({ items: [] }),
    } as never,
    sessionClaimOptions: {
      staleAfterMs: 60_000,
      heartbeatIntervalMs: 60_000,
      pollIntervalMs: 1,
    },
  })
  const created = await service.createPaymentSession({
    providerKey: 'stripe',
    paymentId: PAYMENT_ID,
    amount: 25,
    currencyCode: 'USD',
    idempotencyKey,
    organizationId: ORGANIZATION_ID,
    tenantId: TENANT_ID,
  })
  return created.transaction as unknown as StoredRecord
}

async function readDetail(em: MemoryEm, transaction: StoredRecord, gatewayMetadata: unknown): Promise<unknown> {
  ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_manager, entity: { name?: string }) => {
    if (entity.name !== GatewayTransaction.name) return null
    return { ...transaction, gatewayMetadata }
  })
  ;(createRequestContainer as jest.Mock).mockResolvedValue({
    resolve: (key: string) => {
      if (key === 'em') return em
      if (key === 'integrationLogService') return { query: async () => ({ items: [] }) }
      throw new Error(`unexpected resolve(${key})`)
    },
  })
  const response = await getTransactionDetail(
    new Request(`http://localhost/api/payment_gateways/transactions/${transaction.id}`),
    { params: { id: transaction.id } },
  )
  expect(response.status).toBe(200)
  return response.json()
}

function assertSecretHidden(body: unknown): void {
  expect(JSON.stringify(body)).not.toContain(PROVIDER_CLIENT_SECRET)
  const metadata = (body as { transaction?: { gatewayMetadata?: Record<string, unknown> } }).transaction?.gatewayMetadata
  expect(metadata).toEqual(expect.objectContaining({
    paymentIntentId: PROVIDER_SESSION_ID,
  }))
}

describe('payment transaction detail does not disclose the provider client secret', () => {
  const originalAppUrl = process.env.APP_URL

  beforeAll(() => {
    setGlobalEventBus({ emit: async () => {} })
  })

  beforeEach(() => {
    clearGatewayAdapters()
    jest.clearAllMocks()
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      tenantId: TENANT_ID,
      orgId: ORGANIZATION_ID,
      sub: USER_ID,
    })
    ;(checkRateLimit as jest.Mock).mockResolvedValue(null)
    ;(getClientIp as jest.Mock).mockReturnValue('127.0.0.1')
  })

  afterEach(() => {
    clearGatewayAdapters()
    if (originalAppUrl === undefined) delete process.env.APP_URL
    else process.env.APP_URL = originalAppUrl
  })

  it('authorizes the default employee payment view without payment management', () => {
    const granted = employeeFeatures()
    const view = transactionDetailMetadata.GET?.requireFeatures ?? []
    expect(authorizeFeatures(view, { grantedFeatures: granted, scopeAllowed: true })).toBe(true)
    expect(authorizeFeatures(transactionsPageMetadata.requireFeatures ?? [], {
      grantedFeatures: granted,
      scopeAllowed: true,
    })).toBe(true)
    expect(authorizeFeatures(['payment_gateways.manage'], {
      grantedFeatures: granted,
      scopeAllowed: true,
    })).toBe(false)
  })

  it.each(stripeAdapters)(
    'hides the client secret from a view-only transaction detail after a %s session is decrypted',
    async (version, adapter) => {
      const em = makeMemoryEm()
      const transaction = await createStripeSession(em, adapter, version)
      expect(transaction.clientSecret).toBe(PROVIDER_CLIENT_SECRET)
      const body = await readDetail(em, transaction, decryptStoredMetadata(transaction.gatewayMetadata))
      assertSecretHidden(body)
    },
  )

  it.each(stripeAdapters)(
    'hides the client secret from a view-only transaction detail after a %s session is stored without encryption',
    async (version, adapter) => {
      const em = makeMemoryEm()
      const transaction = await createStripeSession(em, adapter, version)
      const body = await readDetail(em, transaction, transaction.gatewayMetadata)
      assertSecretHidden(body)
    },
  )

  it('hides the client secret when the checkout submit path stores the session under an idempotency key', async () => {
    const em = makeMemoryEm()
    const transaction = await createStripeSession(
      em,
      stripeAdapterV20241218,
      '2024-12-18',
      'checkout-idempotency-key',
    )
    expect(transaction.clientSecret).toBe(PROVIDER_CLIENT_SECRET)
    const body = await readDetail(em, transaction, decryptStoredMetadata(transaction.gatewayMetadata))
    assertSecretHidden(body)
  })

  it('still returns the client secret to the payer completing that checkout', async () => {
    process.env.APP_URL = 'https://merchant.example'
    const em = makeMemoryEm()
    const transaction = await createStripeSession(em, stripeAdapterV20241218, '2024-12-18', 'payer-idempotency-key')
    const link = {
      id: LINK_ID,
      name: 'Donation',
      title: 'Donation',
      slug: 'donate',
      status: 'active',
      pricingMode: 'custom_amount',
      customAmountMin: '1.00',
      customAmountMax: '100.00',
      customAmountCurrencyCode: 'USD',
      gatewayProviderKey: 'stripe',
      gatewaySettings: null,
      legalDocuments: null,
      collectCustomerDetails: false,
      customerFieldsSchema: [],
      organizationId: ORGANIZATION_ID,
      tenantId: TENANT_ID,
      templateId: null,
    }
    const checkoutTransaction = {
      id: CHECKOUT_TRANSACTION_ID,
      linkId: LINK_ID,
      status: 'pending',
      amount: '25.00',
      currencyCode: 'USD',
      gatewayTransactionId: transaction.id,
      paymentStatus: 'pending',
      organizationId: ORGANIZATION_ID,
      tenantId: TENANT_ID,
      idempotencyKey: 'payer-idempotency-key',
    }
    ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_manager, entity: { name?: string }) => {
      if (entity === CheckoutLink || entity.name === CheckoutLink.name) return link
      if (entity === CheckoutTransaction || entity.name === CheckoutTransaction.name) return checkoutTransaction
      return null
    })
    ;(createRequestContainer as jest.Mock).mockResolvedValue({
      resolve: (key: string) => {
        if (key === 'em') return em
        if (key === 'rateLimiterService') return { trustProxyDepth: 0 }
        if (key === 'commandBus') return { execute: jest.fn() }
        if (key === 'paymentGatewayService') return { createPaymentSession: jest.fn() }
        throw new Error(`unexpected resolve(${key})`)
      },
    })

    const response = await submitCheckout(
      new Request('https://merchant.example/api/checkout/pay/donate/submit', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': 'payer-idempotency-key',
          origin: 'https://merchant.example',
        },
        body: JSON.stringify({ customerData: {}, acceptedLegalConsents: {}, amount: 25 }),
      }),
      { params: { slug: 'donate' } },
    )

    expect(response.status).toBe(200)
    expect(JSON.stringify(await response.json())).toContain(PROVIDER_CLIENT_SECRET)
  })
})
