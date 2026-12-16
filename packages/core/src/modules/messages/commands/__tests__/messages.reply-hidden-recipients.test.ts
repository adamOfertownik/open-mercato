import { POST as replyPost } from '@open-mercato/core/modules/messages/api/[id]/reply/route'
import { GET as getMessage } from '@open-mercato/core/modules/messages/api/[id]/route'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { Message, MessageObject, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import handleMessageSent from '@open-mercato/core/modules/messages/subscribers/message-notification'
import '@open-mercato/core/modules/messages/commands/messages'

const resolveMessageContextMock = jest.fn()
const canUseMessageEmailFeatureMock = jest.fn()
const emitMessagesEventMock = jest.fn(async () => undefined)
const enqueuedEmailJobs: Array<Record<string, unknown>> = []
const notifiedRecipientIds: string[][] = []

jest.mock('@open-mercato/core/modules/messages/lib/routeHelpers', () => ({
  resolveMessageContext: (...args: unknown[]) => resolveMessageContextMock(...args),
  canUseMessageEmailFeature: (...args: unknown[]) => canUseMessageEmailFeatureMock(...args),
  hasOrganizationAccess: () => true,
}))

jest.mock('@open-mercato/core/modules/messages/events', () => ({
  emitMessagesEvent: (...args: unknown[]) => emitMessagesEventMock(...args),
}))

jest.mock('@open-mercato/core/modules/messages/lib/attachments', () => ({
  linkAttachmentsToMessage: jest.fn(),
  linkLibraryAttachmentsToMessage: jest.fn(),
  copyAttachmentsForForwardMessages: jest.fn(),
}))

jest.mock('@open-mercato/queue', () => ({
  createQueue: () => ({
    enqueue: async (job: Record<string, unknown>) => {
      enqueuedEmailJobs.push(job)
      return 'job'
    },
  }),
}))

jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({
    createBatch: async (input: { recipientUserIds?: string[] }) => {
      notifiedRecipientIds.push([...(input.recipientUserIds ?? [])])
      return []
    },
  }),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const originalMessageId = '33333333-3333-4333-8333-333333333333'
const replyMessageId = '44444444-4444-4444-8444-444444444444'
const senderUserId = '55555555-5555-4555-8555-555555555555'
const toUserId = '66666666-6666-4666-8666-666666666666'
const ccUserId = '77777777-7777-4777-8777-777777777777'
const firstHiddenUserId = '88888888-8888-4888-8888-888888888888'
const secondHiddenUserId = '99999999-9999-4999-8999-999999999999'
const hiddenUserIds = [firstHiddenUserId, secondHiddenUserId]

type RecipientRow = {
  id: string
  messageId: string
  recipientUserId: string
  recipientType: 'to' | 'cc' | 'bcc'
  status: 'unread' | 'read' | 'archived'
  deletedAt: Date | null
}

type StoredMessage = {
  id: string
  threadId: string | null
  parentMessageId: string | null
  senderUserId: string
  subject: string
  body: string
  bodyFormat: 'text' | 'markdown'
  type: string
  visibility: 'internal' | 'public' | null
  priority: string
  status: string
  isDraft: boolean
  sentAt: Date | null
  sendViaEmail: boolean
  tenantId: string
  organizationId: string | null
  deletedAt: Date | null
  sourceEntityType: string | null
  sourceEntityId: string | null
  externalEmail: string | null
  externalName: string | null
  actionData: null
  actionTaken: null
  actionTakenAt: null
  actionTakenByUserId: null
}

function buildOriginalMessage(): StoredMessage {
  return {
    id: originalMessageId,
    threadId: originalMessageId,
    parentMessageId: null,
    senderUserId,
    subject: 'Quarterly plan',
    body: 'Original body',
    bodyFormat: 'text',
    type: 'default',
    visibility: 'internal',
    priority: 'normal',
    status: 'sent',
    isDraft: false,
    sentAt: new Date('2026-06-01T12:00:00.000Z'),
    sendViaEmail: false,
    tenantId,
    organizationId,
    deletedAt: null,
    sourceEntityType: null,
    sourceEntityId: null,
    externalEmail: null,
    externalName: null,
    actionData: null,
    actionTaken: null,
    actionTakenAt: null,
    actionTakenByUserId: null,
  }
}

function buildOriginalRecipients(): RecipientRow[] {
  return [
    {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      messageId: originalMessageId,
      recipientUserId: firstHiddenUserId,
      recipientType: 'bcc',
      status: 'unread',
      deletedAt: null,
    },
    {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      messageId: originalMessageId,
      recipientUserId: toUserId,
      recipientType: 'to',
      status: 'unread',
      deletedAt: null,
    },
    {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      messageId: originalMessageId,
      recipientUserId: secondHiddenUserId,
      recipientType: 'bcc',
      status: 'unread',
      deletedAt: null,
    },
    {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      messageId: originalMessageId,
      recipientUserId: ccUserId,
      recipientType: 'cc',
      status: 'unread',
      deletedAt: null,
    },
  ]
}

function matchesDeletedAt(row: { deletedAt: Date | null }, where: Record<string, unknown>): boolean {
  if (!Object.prototype.hasOwnProperty.call(where, 'deletedAt')) return true
  return row.deletedAt === where.deletedAt
}

function messageIdMatches(rowMessageId: string, whereMessageId: unknown): boolean {
  if (typeof whereMessageId === 'string') return rowMessageId === whereMessageId
  if (whereMessageId && typeof whereMessageId === 'object' && '$in' in whereMessageId) {
    const ids = (whereMessageId as { $in?: unknown }).$in
    return Array.isArray(ids) && ids.includes(rowMessageId)
  }
  return false
}

describe('reply recipient expansion keeps blind recipients hidden', () => {
  let messages: Map<string, StoredMessage>
  let recipients: RecipientRow[]
  let container: { resolve: (name: string) => unknown }

  beforeEach(() => {
    jest.clearAllMocks()
    enqueuedEmailJobs.length = 0
    notifiedRecipientIds.length = 0
    messages = new Map([[originalMessageId, buildOriginalMessage()]])
    recipients = buildOriginalRecipients()
    canUseMessageEmailFeatureMock.mockResolvedValue(true)

    const em = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Message) {
          const message = messages.get(String(where.id))
          if (!message || message.deletedAt) return null
          if (where.tenantId && message.tenantId !== where.tenantId) return null
          return message
        }
        if (entity === MessageRecipient) {
          return recipients.find((row) => (
            (where.messageId === undefined || messageIdMatches(row.messageId, where.messageId))
            && (where.recipientUserId === undefined || row.recipientUserId === where.recipientUserId)
            && matchesDeletedAt(row, where)
          )) ?? null
        }
        return null
      }),
      find: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) => {
        if (entity === MessageObject) return []
        if (entity === Message) {
          return Array.from(messages.values()).filter((message) => {
            if (where.threadId && message.threadId !== where.threadId) return false
            if (where.tenantId && message.tenantId !== where.tenantId) return false
            if (where.organizationId && message.organizationId !== where.organizationId) return false
            if (Object.prototype.hasOwnProperty.call(where, 'deletedAt') && message.deletedAt !== where.deletedAt) return false
            if (where.isDraft === false && message.isDraft) return false
            return true
          })
        }
        if (entity === MessageRecipient) {
          return recipients.filter((row) => (
            (where.messageId === undefined || messageIdMatches(row.messageId, where.messageId))
            && (where.recipientUserId === undefined || row.recipientUserId === where.recipientUserId)
            && matchesDeletedAt(row, where)
          ))
        }
        return []
      }),
      transactional: jest.fn(async (callback: (trx: {
        create: (entity: unknown, data: Record<string, unknown>) => Record<string, unknown>
        persist: (entity: unknown) => { flush: () => Promise<void> }
        flush: () => Promise<void>
      }) => Promise<void>) => {
        const trx = {
          create: (entity: unknown, data: Record<string, unknown>) => {
            if (entity === Message) {
              const message: StoredMessage = {
                ...(data as StoredMessage),
                id: replyMessageId,
                deletedAt: null,
              }
              messages.set(message.id, message)
              return message
            }
            if (entity === MessageRecipient) {
              const row: RecipientRow = {
                id: `recipient-${recipients.length + 1}`,
                messageId: String(data.messageId),
                recipientUserId: String(data.recipientUserId),
                recipientType: (data.recipientType as RecipientRow['recipientType']) ?? 'to',
                status: (data.status as RecipientRow['status']) ?? 'unread',
                deletedAt: null,
              }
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

    container = {
      resolve: (name: string) => {
        if (name === 'em') return { fork: () => em }
        if (name === 'eventBus') return { emitEvent: async () => undefined, emit: async () => undefined }
        if (name === 'commandBus') {
          return {
            execute: async (commandId: string, options: { input: unknown; ctx: unknown }) => {
              const command = commandRegistry.get(commandId)
              if (!command) throw new Error(`Missing command ${commandId}`)
              const result = await command.execute(options.input, options.ctx as never)
              return { result, logEntry: null }
            },
          }
        }
        throw new Error(`Unresolved dependency ${name}`)
      },
    }
  })

  async function reply(actorUserId: string, body: Record<string, unknown>): Promise<string> {
    resolveMessageContextMock.mockResolvedValue({
      ctx: {
        container,
        auth: { sub: actorUserId, tenantId, features: ['messages.compose', 'messages.email'] },
      },
      scope: { tenantId, organizationId, userId: actorUserId },
    })

    const response = await replyPost(
      new Request(`http://localhost/api/messages/${originalMessageId}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      { params: { id: originalMessageId } },
    )
    const payload = await response.json() as { id?: string; error?: string }
    if (response.status !== 201 || typeof payload.id !== 'string') {
      throw new Error(`Reply failed with ${response.status}: ${JSON.stringify(payload)}`)
    }
    return payload.id
  }

  function replyRecipientIds(messageId: string): string[] {
    return recipients
      .filter((row) => row.messageId === messageId && row.deletedAt === null)
      .map((row) => row.recipientUserId)
  }

  function sentEventRecipientIds(): string[] {
    const call = emitMessagesEventMock.mock.calls.find((entry) => entry[0] === 'messages.message.sent')
    const payload = call?.[1] as { recipientUserIds?: string[] } | undefined
    return payload?.recipientUserIds ?? []
  }

  async function deliverSentMessage(): Promise<void> {
    const call = emitMessagesEventMock.mock.calls.find((entry) => entry[0] === 'messages.message.sent')
    expect(call).toBeTruthy()
    await handleMessageSent(call?.[1] as {
      messageId: string
      senderUserId: string
      recipientUserIds: string[]
      sendViaEmail: boolean
      tenantId: string
      organizationId: string | null
    }, {
      resolve: () => ({ fork: () => ({ findOne: async () => null }) }),
    })
  }

  function expectHiddenPeopleExcluded(audience: string[]): void {
    for (const hiddenUserId of hiddenUserIds) {
      expect(audience).not.toContain(hiddenUserId)
    }
  }

  async function openReplyAs(actorUserId: string, messageId: string): Promise<Array<{ userId?: string; type?: string }>> {
    resolveMessageContextMock.mockResolvedValue({
      ctx: { container, auth: { sub: actorUserId, tenantId } },
      scope: { tenantId, organizationId, userId: actorUserId },
    })
    const response = await getMessage(
      new Request(`http://localhost/api/messages/${messageId}?skipMarkRead=1`),
      { params: { id: messageId } },
    )
    const payload = await response.json() as { recipients?: Array<{ userId?: string; type?: string }>; error?: string }
    if (response.status !== 200) {
      throw new Error(`Open reply failed with ${response.status}: ${JSON.stringify(payload)}`)
    }
    return payload.recipients ?? []
  }

  it('does not reveal or deliver to blind recipients when a To recipient replies to all', async () => {
    const replyId = await reply(toUserId, {
      body: 'Reply that visible participants may read',
      replyAll: true,
      sendViaEmail: true,
    })

    const storedAudience = replyRecipientIds(replyId)
    expectHiddenPeopleExcluded(storedAudience)
    expect(storedAudience).toEqual(expect.arrayContaining([senderUserId, ccUserId]))
    expect(storedAudience).not.toContain(toUserId)

    const deliveredAudience = sentEventRecipientIds()
    expectHiddenPeopleExcluded(deliveredAudience)
    expect(deliveredAudience).toEqual(expect.arrayContaining([senderUserId, ccUserId]))

    await deliverSentMessage()
    expectHiddenPeopleExcluded(notifiedRecipientIds.flat())
    expectHiddenPeopleExcluded(enqueuedEmailJobs.map((job) => String(job.recipientUserId)))
    expect(enqueuedEmailJobs.map((job) => job.recipientUserId)).toEqual(
      expect.arrayContaining([senderUserId, ccUserId]),
    )

    const visibleToCc = await openReplyAs(ccUserId, replyId)
    expectHiddenPeopleExcluded(visibleToCc.map((recipient) => String(recipient.userId)))
    expect(visibleToCc.map((recipient) => recipient.userId)).toEqual(
      expect.arrayContaining([senderUserId, ccUserId]),
    )
  })

  it('does not expand an empty recipient list into blind recipients on reply-all', async () => {
    const replyId = await reply(toUserId, {
      body: 'Reply all with an empty recipient list',
      recipients: [],
      replyAll: true,
      sendViaEmail: true,
    })

    expectHiddenPeopleExcluded(replyRecipientIds(replyId))
    expectHiddenPeopleExcluded(sentEventRecipientIds())
    const visibleToCc = await openReplyAs(ccUserId, replyId)
    expectHiddenPeopleExcluded(visibleToCc.map((recipient) => String(recipient.userId)))
  })

  it('does not copy blind recipients when the sender replies to all', async () => {
    const replyId = await reply(senderUserId, {
      body: 'Sender reply all',
      replyAll: true,
      sendViaEmail: true,
    })

    const storedAudience = replyRecipientIds(replyId)
    expectHiddenPeopleExcluded(storedAudience)
    expect(storedAudience).toEqual(expect.arrayContaining([toUserId, ccUserId]))
    expectHiddenPeopleExcluded(sentEventRecipientIds())

    const visibleToTo = await openReplyAs(toUserId, replyId)
    expectHiddenPeopleExcluded(visibleToTo.map((recipient) => String(recipient.userId)))
  })

  it('does not copy other blind recipients when a blind recipient replies to all', async () => {
    const replyId = await reply(firstHiddenUserId, {
      body: 'Blind recipient reply all',
      replyAll: true,
      sendViaEmail: true,
    })

    const storedAudience = replyRecipientIds(replyId)
    expect(storedAudience).not.toContain(secondHiddenUserId)
    expect(storedAudience).not.toContain(firstHiddenUserId)
    expect(storedAudience).toEqual(expect.arrayContaining([senderUserId, toUserId, ccUserId]))
    expect(sentEventRecipientIds()).not.toContain(secondHiddenUserId)

    const visibleToTo = await openReplyAs(toUserId, replyId)
    expect(visibleToTo.map((recipient) => recipient.userId)).not.toContain(secondHiddenUserId)
  })

  it('does not address a blind recipient when a Cc recipient replies to all', async () => {
    const replyId = await reply(ccUserId, {
      body: 'Cc reply all',
      replyAll: true,
      sendViaEmail: false,
    })

    const storedAudience = replyRecipientIds(replyId)
    expectHiddenPeopleExcluded(storedAudience)
    expect(storedAudience).toEqual(expect.arrayContaining([senderUserId, toUserId]))
    expectHiddenPeopleExcluded(sentEventRecipientIds())

    const visibleToTo = await openReplyAs(toUserId, replyId)
    expectHiddenPeopleExcluded(visibleToTo.map((recipient) => String(recipient.userId)))
  })

  it('does not select a blind recipient when the sender replies without naming recipients', async () => {
    const replyId = await reply(senderUserId, {
      body: 'Sender reply',
      replyAll: false,
      sendViaEmail: true,
    })

    expectHiddenPeopleExcluded(replyRecipientIds(replyId))
    expectHiddenPeopleExcluded(sentEventRecipientIds())
    await deliverSentMessage()
    expectHiddenPeopleExcluded(enqueuedEmailJobs.map((job) => String(job.recipientUserId)))
  })

  it('keeps a direct reply from a visible recipient limited to the sender', async () => {
    const replyId = await reply(toUserId, {
      body: 'Direct reply',
      replyAll: false,
      sendViaEmail: true,
    })

    expect(replyRecipientIds(replyId)).toEqual([senderUserId])
    expectHiddenPeopleExcluded(sentEventRecipientIds())
    await deliverSentMessage()
    expect(enqueuedEmailJobs.map((job) => job.recipientUserId)).toEqual([senderUserId])
  })

  it('does not add blind recipients when the reply names its own recipient list', async () => {
    const replyId = await reply(toUserId, {
      body: 'Explicit reply',
      recipients: [{ userId: senderUserId, type: 'to' }],
      replyAll: true,
      sendViaEmail: true,
    })

    expect(replyRecipientIds(replyId)).toEqual([senderUserId])
    expectHiddenPeopleExcluded(sentEventRecipientIds())
  })
})
