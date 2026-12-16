/** @jest-environment node */
import { POST } from '@open-mercato/core/modules/payment_gateways/api/webhook/[provider]/route'
import {
  clearWebhookHandlers,
  getWebhookHandler,
} from '@open-mercato/shared/modules/payment_gateways/types'
import { DEFAULT_WEBHOOK_BODY_LIMIT_BYTES } from '@open-mercato/shared/lib/webhooks'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { register as registerStripeGateway } from '../../../../../../gateway-stripe/src/modules/gateway_stripe/di'
import { register as registerAppExample } from '../../../../../../../apps/mercato/src/modules/example/di'
import { register as registerTemplateExample } from '../../../../../../../packages/create-app/template/src/modules/example/di'

const CHUNK_BYTES = 32 * 1024
const OVERSIZED_BODY_BYTES = DEFAULT_WEBHOOK_BODY_LIMIT_BYTES + (512 * 1024)

type RateLimiter = {
  trustProxyDepth: number
  consume: jest.Mock
}

const harness: { rateLimiter: RateLimiter | null } = {
  rateLimiter: null,
}

jest.mock('@open-mercato/webhooks/modules/webhooks/lib/adapter-registry', () => ({
  registerWebhookEndpointAdapter: jest.fn(),
}), { virtual: true })

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'rateLimiterService') {
        if (!harness.rateLimiter) {
          throw new Error('rate limiter unavailable')
        }
        return harness.rateLimiter
      }
      return {}
    },
  })),
}))

function countedStream(totalBytes: number): { stream: ReadableStream<Uint8Array>; delivered: () => number } {
  let deliveredBytes = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (deliveredBytes >= totalBytes) {
        controller.close()
        return
      }
      const size = Math.min(CHUNK_BYTES, totalBytes - deliveredBytes)
      controller.enqueue(new Uint8Array(size))
      deliveredBytes += size
    },
  })
  return { stream, delivered: () => deliveredBytes }
}

function webhookRequest(
  provider: string,
  body: ReadableStream<Uint8Array>,
  headers: Record<string, string>,
): Request {
  return new Request(`http://localhost/api/payment_gateways/webhook/${provider}`, {
    method: 'POST',
    headers,
    body,
    duplex: 'half',
  })
}

const emptyContainer = { register() {} } as unknown as AppContainer

function installProviders(register: (container: AppContainer) => void): void {
  clearWebhookHandlers()
  register(emptyContainer)
}

async function postOversizedBody(
  provider: string,
  headers: Record<string, string>,
): Promise<{ status: number; deliveredBytes: number }> {
  const registration = getWebhookHandler(provider)
  expect(registration?.handler).toEqual(expect.any(Function))

  const { stream, delivered } = countedStream(OVERSIZED_BODY_BYTES)
  const response = await POST(webhookRequest(provider, stream, headers), { params: { provider } })

  return { status: response.status, deliveredBytes: delivered() }
}

function expectBodyRefusedBeforeFullBuffer(result: { status: number; deliveredBytes: number }): void {
  expect(result.status).toBeGreaterThanOrEqual(400)
  expect(result.status).toBeLessThan(500)
  expect(result.deliveredBytes).toBeLessThan(OVERSIZED_BODY_BYTES)
}

type ProviderCase = {
  source: string
  provider: string
  register: (container: AppContainer) => void
}

const providerCases: ProviderCase[] = [
  { source: 'gateway-stripe', provider: 'stripe', register: registerStripeGateway },
  { source: 'app example module', provider: 'mock', register: registerAppExample },
  { source: 'app example module', provider: 'mock_usd', register: registerAppExample },
  { source: 'app example module', provider: 'mock_processing', register: registerAppExample },
  { source: 'create-app template example module', provider: 'mock', register: registerTemplateExample },
  { source: 'create-app template example module', provider: 'mock_usd', register: registerTemplateExample },
  { source: 'create-app template example module', provider: 'mock_processing', register: registerTemplateExample },
]

describe('payment webhook intake refuses oversized bodies before buffering them', () => {
  beforeEach(() => {
    harness.rateLimiter = {
      trustProxyDepth: 0,
      consume: jest.fn(async () => ({
        allowed: true,
        remainingPoints: 59,
        msBeforeNext: 0,
        consumedPoints: 1,
      })),
    }
  })

  afterEach(() => {
    clearWebhookHandlers()
    harness.rateLimiter = null
  })

  test.each(providerCases)(
    '$source $provider does not buffer a chunked body with no declared length after the per-IP limit allows the request',
    async ({ provider, register }) => {
      installProviders(register)
      const result = await postOversizedBody(provider, {})
      expectBodyRefusedBeforeFullBuffer(result)
    },
  )

  test.each(providerCases)(
    '$source $provider does not buffer a chunked body whose declared length is under the cap',
    async ({ provider, register }) => {
      installProviders(register)
      const result = await postOversizedBody(provider, {
        'content-length': String(Math.min(1024, DEFAULT_WEBHOOK_BODY_LIMIT_BYTES)),
      })
      expectBodyRefusedBeforeFullBuffer(result)
    },
  )

  test.each(providerCases)(
    '$source $provider does not buffer a chunked body when no rate limiter is configured',
    async ({ provider, register }) => {
      harness.rateLimiter = null
      installProviders(register)
      const result = await postOversizedBody(provider, {})
      expectBodyRefusedBeforeFullBuffer(result)
    },
  )
})
