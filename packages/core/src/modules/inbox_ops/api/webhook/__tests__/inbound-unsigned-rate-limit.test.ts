/** @jest-environment node */

import { createHmac } from 'node:crypto'
import { POST } from '../inbound'
import { __resetRateLimiterFallback } from '../../../lib/rateLimiter'

const PLACEHOLDER_WEBHOOK_SECRET = 'placeholder-inbox-webhook-secret'
const UNSIGNED_ATTEMPT_CAP = 1200

interface MemoryCache {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: unknown) => Promise<void>
  clear: () => void
}

function makeMemoryCache(): MemoryCache {
  const store = new Map<string, unknown>()
  return {
    get: async (key: string) => (store.has(key) ? store.get(key) : null),
    set: async (key: string, value: unknown) => {
      store.set(key, value)
    },
    clear: () => {
      store.clear()
    },
  }
}

const memoryCache = makeMemoryCache()
let cacheAvailable = true

const mockEm = {
  fork: jest.fn(),
  find: jest.fn(async () => []),
  findOne: jest.fn(async () => null),
  create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'email-1', ...data })),
  persist: jest.fn(),
  flush: jest.fn(async () => undefined),
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => null),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'em') return mockEm
      if (token === 'cache') {
        if (!cacheAvailable) throw new Error('cache unavailable')
        return memoryCache
      }
      throw new Error(`unexpected container token: ${token}`)
    },
  })),
}))

function signedBody(to: string, messageId: string): { body: string; payload: Record<string, unknown> } {
  const payload = {
    from: 'Buyer <buyer@example.com>',
    to,
    subject: 'Purchase order',
    text: `Please fulfill ${messageId}`,
    messageId,
  }
  return { body: JSON.stringify(payload), payload }
}

function webhookRequest(body: string, signature: string): Request {
  const timestamp = String(Math.floor(Date.now() / 1000))
  return new Request('http://localhost/api/inbox_ops/webhook/inbound', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
      'x-webhook-signature': signature,
      'x-webhook-timestamp': timestamp,
    },
    body,
  })
}

function signedRequest(to: string, messageId: string): Request {
  const { body } = signedBody(to, messageId)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = `sha256=${createHmac('sha256', PLACEHOLDER_WEBHOOK_SECRET).update(`${timestamp}.${body}`).digest('hex')}`
  return new Request('http://localhost/api/inbox_ops/webhook/inbound', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
      'x-webhook-signature': signature,
      'x-webhook-timestamp': timestamp,
    },
    body,
  })
}

function unsignedRequest(to: string, index: number): Request {
  const payload = {
    from: 'Unknown <unknown@example.com>',
    to,
    subject: 'Unsolicited',
    text: `unsigned ${index}`,
    messageId: `<unsigned-${index}@example.com>`,
  }
  const body = JSON.stringify(payload)
  return webhookRequest(body, 'sha256=deadbeef')
}

async function floodUnsigned(): Promise<number[]> {
  const statuses: number[] = []
  for (let index = 0; index < UNSIGNED_ATTEMPT_CAP; index += 1) {
    const response = await POST(unsignedRequest(`flood-${index % 5}@inbox.example`, index))
    statuses.push(response.status)
    if (response.status === 429) break
  }
  return statuses
}

describe('custom inbound webhook shared budget', () => {
  const originalCustomSecret = process.env.INBOX_OPS_WEBHOOK_SECRET
  const originalResendSecret = process.env.RESEND_WEBHOOK_SIGNING_SECRET

  beforeEach(() => {
    cacheAvailable = true
    memoryCache.clear()
    __resetRateLimiterFallback()
    mockEm.fork.mockReturnValue(mockEm)
    process.env.INBOX_OPS_WEBHOOK_SECRET = PLACEHOLDER_WEBHOOK_SECRET
    delete process.env.RESEND_WEBHOOK_SIGNING_SECRET
  })

  afterEach(() => {
    if (originalCustomSecret === undefined) delete process.env.INBOX_OPS_WEBHOOK_SECRET
    else process.env.INBOX_OPS_WEBHOOK_SECRET = originalCustomSecret
    if (originalResendSecret === undefined) delete process.env.RESEND_WEBHOOK_SIGNING_SECRET
    else process.env.RESEND_WEBHOOK_SIGNING_SECRET = originalResendSecret
  })

  async function expectSignedDeliverySurvivesUnsignedFlood(firstTo: string, secondTo: string) {
    const before = await POST(signedRequest(firstTo, '<signed-before@example.com>'))
    expect(before.status).toBeLessThan(400)

    const unsignedStatuses = await floodUnsigned()
    expect(unsignedStatuses.length).toBeGreaterThan(0)
    expect(unsignedStatuses.every((status) => status >= 400)).toBe(true)

    const after = await POST(signedRequest(secondTo, '<signed-after@example.com>'))
    expect(after.status).toBe(before.status)
  }

  it('does not let rejected unsigned requests lock out a later signed delivery on the shared cache', async () => {
    await expectSignedDeliverySurvivesUnsignedFlood('orders-a@inbox.example', 'orders-b@inbox.example')
  })

  it('does not let rejected unsigned requests lock out a later signed delivery when the shared cache is down', async () => {
    cacheAvailable = false
    await expectSignedDeliverySurvivesUnsignedFlood('orders-c@inbox.example', 'orders-d@inbox.example')
  })
})
