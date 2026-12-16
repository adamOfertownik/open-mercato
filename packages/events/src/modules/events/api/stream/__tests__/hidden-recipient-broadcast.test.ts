import '../../../../../../../core/src/modules/messages/events'

const toUserId = '44444444-4444-4444-8444-444444444444'
const ccUserId = '55555555-5555-4555-8555-555555555555'
const bccUserId = '66666666-6666-4666-8666-666666666666'
const otherBccUserId = '77777777-7777-4777-8777-777777777777'
const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const messageId = '99999999-9999-4999-8999-999999999999'

type EmitOptions = {
  tenantId?: string | null
  organizationId?: string | null
}

type GlobalEventTap = (
  eventName: string,
  payload: Record<string, unknown>,
  options?: EmitOptions,
) => void | Promise<void>

let capturedTap: GlobalEventTap | undefined

jest.mock('@open-mercato/shared/lib/api/context', () => ({
  resolveRequestContext: jest.fn(async () => ({
    ctx: {
      auth: { tenantId, sub: toUserId, orgId: organizationId, roles: [] },
      selectedOrganizationId: organizationId,
    },
    container: {},
  })),
}))

jest.mock('../../../../../bus', () => ({
  registerGlobalEventTap: jest.fn((handler: GlobalEventTap) => {
    capturedTap = handler
  }),
  registerCrossProcessEventListener: jest.fn(),
}))

import { GET } from '@open-mercato/events/modules/events/api/stream/route'

async function readNextChunk(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const pending = reader.read()
  let timer: ReturnType<typeof setTimeout> | undefined
  const outcome = await Promise.race([
    pending.then((result) => ({ timedOut: false as const, result })),
    new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), 300)
    }),
  ])
  if (timer) clearTimeout(timer)
  if (outcome.timedOut || outcome.result.done || !outcome.result.value) return ''
  return new TextDecoder().decode(outcome.result.value)
}

describe('hidden recipient client broadcast', () => {
  it('does not deliver blind-copy account ids to a visible recipient over the event stream', async () => {
    const controller = new AbortController()
    const req = new Request('http://localhost/api/events/stream', { signal: controller.signal })
    const response = await GET(req)
    expect(response.status).toBe(200)

    const reader = (response.body as ReadableStream<Uint8Array>).getReader()
    const connected = await reader.read()
    expect(new TextDecoder().decode(connected.value)).toContain('connected')
    expect(capturedTap).toBeDefined()

    const pendingChunk = readNextChunk(reader)
    await capturedTap?.(
      'messages.message.sent',
      {
        messageId,
        senderUserId: '33333333-3333-4333-8333-333333333333',
        recipientUserIds: [toUserId, ccUserId, bccUserId, otherBccUserId],
        sendViaEmail: false,
        tenantId,
        organizationId,
      },
      { tenantId, organizationId },
    )
    let delivered = ''
    try {
      delivered = await pendingChunk
      expect(delivered).not.toContain(bccUserId)
      expect(delivered).not.toContain(otherBccUserId)
    } finally {
      try { await reader.cancel() } catch { /* stream already closed */ }
      controller.abort()
    }
  })
})
