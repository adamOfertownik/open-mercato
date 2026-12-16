import '@open-mercato/core/modules/messages/commands/messages'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { Message, MessageObject, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import { GET as getMessage } from '@open-mercato/core/modules/messages/api/[id]/route'

const emitMessagesEventMock = jest.fn(async () => undefined)
const resolveMessageContextMock = jest.fn()

jest.mock('@open-mercato/core/modules/messages/events', () => ({
  emitMessagesEvent: (...args: unknown[]) => emitMessagesEventMock(...args),
}))

jest.mock('@open-mercato/core/modules/messages/lib/attachments', () => ({
  linkAttachmentsToMessage: jest.fn(),
  linkLibraryAttachmentsToMessage: jest.fn(),
  copyAttachmentsForForwardMessages: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/messages/lib/routeHelpers', () => ({
  resolveMessageContext: (...args: unknown[]) => resolveMessageContextMock(...args),
  hasOrganizationAccess: () => true,
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const originalMessageId = '33333333-3333-4333-8333-333333333333'
const replyMessageId = '44444444-4444-4444-8444-444444444444'
const senderUserId = '55555555-5555-4555-8555-555555555555'
const toUserId = '66666666-6666-4666-8666-666666666666'
const ccUserId = '77777777-7777-4777-8777-777777777777'
const bccUserId = '88888888-8888-4888-8888-888888888888'
const otherBccUserId = '99999999-9999-4999-8999-999999999999'

type RecipientRow = {
  messageId: string
  recipientUserId: string
  recipientType: 'to' | 'cc' | 'bcc'
  status: string
  readAt: Date | null
  deletedAt: Date | null
}

function buildOriginalRecipients(firstType: 'to' | 'bcc' = 'to'): RecipientRow[] {
  const row = (recipientUserId: string, recipientType: RecipientRow['recipientType']): RecipientRow => ({
    messageId: originalMessageId,
    recipientUserId,
    recipientType,
    status: 'unread',
    readAt: null,
    deletedAt: null,
  })
  const rows = [row(toUserId, 'to'), row(ccUserId, 'cc'), row(bccUserId, 'bcc'), row(otherBccUserId, 'bcc')]
  return firstType === 'bcc' ? [rows[2], rows[3], rows[0], rows[1]] : rows
}

function setup(recipients: RecipientRow[]) {
  const original = {
    id: originalMessageId,
    type: 'default',
    visibility: 'internal',
    threadId: null,
    parentMessageId: null,
    senderUserId,
    subject: 'Quarterly plan',
    body: 'Body',
    bodyFormat: 'text',
    priority: 'normal',
    isDraft: false,
    sentAt: new Date('2026-01-01T00:00:00.000Z'),
    tenantId,
    organizationId,
    deletedAt: null,
  }
  const matches = (row: RecipientRow, where: Record<string, unknown>) => (
    (where.messageId === undefined || row.messageId === where.messageId)
    && (where.recipientUserId === undefined || row.recipientUserId === where.recipientUserId)
    && row.deletedAt === null
  )
  const em: Record<string, unknown> = {
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === Message) return where.id === originalMessageId ? original : null
      if (entity === MessageRecipient) return recipients.find((row) => matches(row, where)) ?? null
      return null
    }),
    find: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) => {
      if (entity === MessageObject) return []
      if (entity === Message) return [original]
      if (entity === MessageRecipient) return recipients.filter((row) => matches(row, where))
      return []
    }),
    transactional: jest.fn(async (callback: (trx: unknown) => Promise<void>) => {
      const trx = {
        create: (entity: unknown, data: Record<string, unknown>) => {
          if (entity === Message) return { ...data, id: replyMessageId }
          if (entity === MessageRecipient) {
            const row = { ...data, readAt: null, deletedAt: null } as RecipientRow
            recipients.push(row)
            return row
          }
          return { ...data }
        },
        persist: () => trx,
        flush: async () => undefined,
      }
      await callback(trx)
    }),
  }
  em.fork = () => em
  const container = {
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'eventBus') return { emitEvent: async () => undefined, emit: async () => undefined }
      throw new Error(`Unresolved dependency ${name}`)
    },
  }
  return { container, recipients }
}

async function runReply(
  container: unknown,
  userId: string,
  input: Record<string, unknown>,
): Promise<string[]> {
  const command = commandRegistry.get('messages.messages.reply')
  if (!command) throw new Error('reply command not registered')
  const result = await command.execute(
    { messageId: originalMessageId, tenantId, organizationId, userId, body: 'Reply', ...input },
    { container, auth: null, organizationScope: null, selectedOrganizationId: organizationId, organizationIds: [organizationId] } as never,
  ) as { recipientUserIds: string[] }
  return result.recipientUserIds
}

function storedReplyRecipients(recipients: RecipientRow[]): string[] {
  return recipients.filter((row) => row.messageId === replyMessageId).map((row) => row.recipientUserId)
}

function sentEventRecipients(): string[] {
  const call = emitMessagesEventMock.mock.calls.find((entry) => entry[0] === 'messages.message.sent') as unknown[] | undefined
  return (call?.[1] as { recipientUserIds?: string[] } | undefined)?.recipientUserIds ?? []
}

describe('messages.messages.reply recipient expansion', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it.each([
    ['To recipient', toUserId, [senderUserId, ccUserId]],
    ['Cc recipient', ccUserId, [senderUserId, toUserId]],
    ['sender', senderUserId, [toUserId, ccUserId]],
    ['blind recipient', bccUserId, [senderUserId, toUserId, ccUserId]],
  ])('reply-all from the %s never adds blind recipients', async (_label, actorUserId, expected) => {
    const { container, recipients } = setup(buildOriginalRecipients())
    const returned = await runReply(container, actorUserId, { replyAll: true, recipients: [] })

    for (const audience of [returned, storedReplyRecipients(recipients), sentEventRecipients()]) {
      expect(audience).not.toContain(otherBccUserId)
      if (actorUserId !== bccUserId) expect(audience).not.toContain(bccUserId)
      expect([...audience].sort()).toEqual([...expected].sort())
    }
  })

  it('does not pick a blind recipient when the sender replies without naming recipients', async () => {
    const { container, recipients } = setup(buildOriginalRecipients('bcc'))
    await runReply(container, senderUserId, {})

    expect(storedReplyRecipients(recipients)).toEqual([toUserId])
    expect(sentEventRecipients()).toEqual([toUserId])
  })

  it('keeps explicitly named recipients unchanged', async () => {
    const { container, recipients } = setup(buildOriginalRecipients())
    await runReply(container, toUserId, { replyAll: true, recipients: [{ userId: ccUserId, type: 'to' }] })

    expect(storedReplyRecipients(recipients)).toEqual([ccUserId])
  })
})

describe('GET /api/messages/[id] recipient visibility', () => {
  async function recipientsSeenBy(userId: string): Promise<Array<{ userId: string; type: string }>> {
    const { container } = setup(buildOriginalRecipients())
    resolveMessageContextMock.mockResolvedValue({
      ctx: { container, auth: { sub: userId, tenantId } },
      scope: { tenantId, organizationId, userId },
    })
    const response = await getMessage(
      new Request(`http://localhost/api/messages/${originalMessageId}?skipMarkRead=1`),
      { params: { id: originalMessageId } },
    )
    expect(response.status).toBe(200)
    const payload = await response.json() as { recipients: Array<{ userId: string; type: string }> }
    return payload.recipients
  }

  it('hides blind recipients from To and Cc recipients', async () => {
    for (const viewer of [toUserId, ccUserId]) {
      const seen = (await recipientsSeenBy(viewer)).map((row) => row.userId)
      expect(seen.sort()).toEqual([toUserId, ccUserId].sort())
    }
  })

  it('shows a blind recipient only their own blind row', async () => {
    const seen = (await recipientsSeenBy(bccUserId)).map((row) => row.userId)
    expect(seen.sort()).toEqual([toUserId, ccUserId, bccUserId].sort())
  })

  it('shows the sender every recipient', async () => {
    const seen = await recipientsSeenBy(senderUserId)
    expect(seen.map((row) => row.userId).sort()).toEqual([toUserId, ccUserId, bccUserId, otherBccUserId].sort())
  })
})
