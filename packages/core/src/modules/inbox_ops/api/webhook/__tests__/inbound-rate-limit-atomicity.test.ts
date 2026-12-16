/** @jest-environment node */

import { createCacheService, createMemoryStrategy, type CacheStrategy } from '@open-mercato/cache'
import { POST } from '../inbound'
import { checkRateLimit, __resetRateLimiterFallback, type RateLimitResult } from '../../../lib/rateLimiter'

const PLACEHOLDER_WEBHOOK_SECRET = 'placeholder-webhook-secret'

type RateLimitConfig = {
  maxPerMinute: number
  maxPerHour: number
  maxPerDay: number
}

const mockEm = {
  fork() {
    return this
  },
  findOne: jest.fn(async () => null),
  create: jest.fn(),
  persist: jest.fn(),
  flush: jest.fn(async () => undefined),
}

const cacheSlot: { current: CacheStrategy | null } = { current: null }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'cache') return cacheSlot.current
      if (token === 'em') return mockEm
      throw new Error(`[internal] unexpected container token ${token}`)
    },
  })),
}))

function freshMemoryCache(): CacheStrategy {
  return createCacheService({ strategy: 'memory' })
}

function unsignedWebhookRequest(nonce: number): Request {
  const body = JSON.stringify({
    from: 'attacker@example.com',
    to: 'inbox@example.com',
    subject: `burst-${nonce}`,
    text: 'unauthenticated',
  })
  const timestamp = String(Math.floor(Date.now() / 1000))
  return new Request('http://localhost/api/inbox_ops/webhook/inbound', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
      'x-webhook-signature': 'sha256=not-a-valid-signature',
      'x-webhook-timestamp': timestamp,
    },
    body,
  })
}

async function admittedCount(
  cache: CacheStrategy,
  key: string,
  total: number,
  config: RateLimitConfig,
): Promise<number> {
  let admitted = 0
  for (let index = 0; index < total; index += 1) {
    const result = await checkRateLimit(cache, key, undefined, config)
    if (!result.allowed) break
    admitted += 1
  }
  return admitted
}

async function concurrentResults(
  cache: CacheStrategy,
  key: string,
  total: number,
  config: RateLimitConfig,
): Promise<RateLimitResult[]> {
  return Promise.all(
    Array.from({ length: total }, () => checkRateLimit(cache, key, undefined, config)),
  )
}

describe('inbox webhook rate limit atomicity', () => {
  beforeEach(() => {
    __resetRateLimiterFallback()
    mockEm.findOne.mockClear()
    mockEm.create.mockClear()
    mockEm.persist.mockClear()
    mockEm.flush.mockClear()
    cacheSlot.current = null
    process.env.INBOX_OPS_WEBHOOK_SECRET = PLACEHOLDER_WEBHOOK_SECRET
    delete process.env.RESEND_WEBHOOK_SIGNING_SECRET
  })

  afterEach(() => {
    delete process.env.INBOX_OPS_WEBHOOK_SECRET
  })

  const windows: Array<{ name: string; config: RateLimitConfig }> = [
    {
      name: 'per-minute',
      config: { maxPerMinute: 3, maxPerHour: 100, maxPerDay: 1000 },
    },
    {
      name: 'per-hour',
      config: { maxPerMinute: 100, maxPerHour: 3, maxPerDay: 1000 },
    },
    {
      name: 'per-day',
      config: { maxPerMinute: 100, maxPerHour: 100, maxPerDay: 3 },
    },
  ]

  describe.each([
    { strategy: 'default memory cache service', create: freshMemoryCache },
    { strategy: 'memory strategy', create: () => createMemoryStrategy() },
  ])('$strategy', ({ create }) => {
    it.each(windows)(
      'does not admit a concurrent burst past the $name cap',
      async ({ config }) => {
        const serialCache = create()
        const serialAdmitted = await admittedCount(serialCache, 'webhook:secret:shared', 30, config)
        expect(serialAdmitted).toBeGreaterThan(0)
        expect(serialAdmitted).toBeLessThan(30)

        const parallelCache = create()
        const burstSize = serialAdmitted * 4
        const results = await concurrentResults(parallelCache, 'webhook:secret:shared', burstSize, config)
        const parallelAdmitted = results.filter((result) => result.allowed).length
        expect(parallelAdmitted).toBeLessThanOrEqual(serialAdmitted)
      },
    )
  })

  it('does not let an unsigned parallel burst look up inbox settings more times than the serial cap', async () => {
    cacheSlot.current = freshMemoryCache()
    let lookupsBeforeRefusal: number | null = null
    const serialAttempts = 40

    for (let index = 0; index < serialAttempts; index += 1) {
      const lookupsBefore = mockEm.findOne.mock.calls.length
      const response = await POST(unsignedWebhookRequest(index))
      expect(response.status === 400 || response.status === 429).toBe(true)
      if (response.status === 429) {
        expect(mockEm.findOne.mock.calls.length).toBe(lookupsBefore)
        lookupsBeforeRefusal = lookupsBefore
        break
      }
    }

    const serialLookups = mockEm.findOne.mock.calls.length
    mockEm.findOne.mockClear()
    cacheSlot.current = freshMemoryCache()

    if (lookupsBeforeRefusal === null) {
      expect(serialLookups).toBe(0)
      await Promise.all(
        Array.from({ length: serialAttempts }, (_, index) => POST(unsignedWebhookRequest(1000 + index))),
      )
      expect(mockEm.findOne).not.toHaveBeenCalled()
      expect(mockEm.persist).not.toHaveBeenCalled()
      return
    }

    const burstSize = lookupsBeforeRefusal * 4
    const responses = await Promise.all(
      Array.from({ length: burstSize }, (_, index) => POST(unsignedWebhookRequest(1000 + index))),
    )
    for (const response of responses) {
      expect(response.status === 400 || response.status === 429).toBe(true)
    }
    expect(mockEm.findOne.mock.calls.length).toBeLessThanOrEqual(lookupsBeforeRefusal)
    expect(mockEm.persist).not.toHaveBeenCalled()
    expect(mockEm.flush).not.toHaveBeenCalled()
  })
})
