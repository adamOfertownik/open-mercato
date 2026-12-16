import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { Message, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import { User } from '@open-mercato/core/modules/auth/data/entities'

const resolveMessageContextMock = jest.fn()

jest.mock('@open-mercato/core/modules/messages/lib/routeHelpers', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/messages/lib/routeHelpers')
  return {
    ...actual,
    resolveMessageContext: (...args: unknown[]) => resolveMessageContextMock(...args),
  }
})

jest.mock('@open-mercato/core/modules/messages/events', () => ({
  emitMessagesEvent: jest.fn(async () => {}),
}))

import { GET as getMessageDetail } from '@open-mercato/core/modules/messages/api/[id]/route'
import { GET as getForwardPreview } from '@open-mercato/core/modules/messages/api/[id]/forward-preview/route'
import { POST as postReply } from '@open-mercato/core/modules/messages/api/[id]/reply/route'
import '@open-mercato/core/modules/messages/commands/messages'
import '@open-mercato/core/modules/messages/commands/recipients'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const senderId = '33333333-3333-4333-8333-333333333333'
const toId = '44444444-4444-4444-8444-444444444444'
const ccId = '55555555-5555-4555-8555-555555555555'
const bccId = '66666666-6666-4666-8666-666666666666'
const otherBccId = '77777777-7777-4777-8777-777777777777'
const outsiderId = '88888888-8888-4888-8888-888888888888'
const messageId = '99999999-9999-4999-8999-999999999999'
const bccReadAt = new Date('2026-04-02T08:15:00.000Z')
const sentAt = new Date('2026-04-01T09:00:00.000Z')

const hiddenMarkers = [
  bccId,
  otherBccId,
  'HiddenBccPerson',
  'SecondBccPerson',
  'hidden-bcc@example.com',
  'second-bcc@example.com',
  bccReadAt.toISOString(),
]

type Row = Record<string, unknown>

function matches(row: Row, where: unknown): boolean {
  if (Array.isArray(where)) return where.some((part) => matches(row, part))
  if (!where || typeof where !== 'object') return true
  for (const [key, expected] of Object.entries(where as Record<string, unknown>)) {
    if (key === '$and') {
      if (!Array.isArray(expected) || !expected.every((part) => matches(row, part))) return false
      continue
    }
    if (key === '$or') {
      if (!Array.isArray(expected) || !expected.some((part) => matches(row, part))) return false
      continue
    }
    if (key === '$not') {
      if (matches(row, expected)) return false
      continue
    }
    const actual = row[key]
    if (expected && typeof expected === 'object' && !(expected instanceof Date) && !Array.isArray(expected)) {
      const operators = expected as Record<string, unknown>
      const known = ['$in', '$nin', '$ne', '$eq']
      const used = Object.keys(operators).filter((operator) => operator.startsWith('$'))
      if (used.length > 0) {
        if (used.some((operator) => !known.includes(operator))) {
          throw new Error(`[internal] unhandled recipient filter ${key}: ${JSON.stringify(operators)}`)
        }
        if ('$in' in operators && !(operators.$in as unknown[]).includes(actual)) return false
        if ('$nin' in operators && (operators.$nin as unknown[]).includes(actual)) return false
        if ('$ne' in operators && actual === operators.$ne) return false
        if ('$eq' in operators && actual !== operators.$eq) return false
        continue
      }
    }
    if (actual !== expected) return false
  }
  return true
}

function createStore() {
  const tables = new Map<object, Row[]>()
  const persistedRecipients: Row[] = []

  const remember = (entity: object, row: Row) => {
    const current = tables.get(entity) ?? []
    current.push(row)
    tables.set(entity, current)
    return row
  }

  const query = (entity: object, where: unknown) => (tables.get(entity) ?? []).filter((row) => matches(row, where))

  const em = {
    find: jest.fn(async (entity: object, where: unknown) => query(entity, where)),
    findOne: jest.fn(async (entity: object, where: unknown) => query(entity, where)[0] ?? null),
    fork() {
      return em
    },
    transactional: jest.fn(async (callback: (trx: typeof em) => Promise<void>) => callback(em)),
    create(entity: object, data: Row) {
      const row: Row = {
        id: entity === Message
          ? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
          : `created-${persistedRecipients.length + 1}`,
        deletedAt: null,
        ...data,
      }
      return remember(entity, row)
    },
    persist(row: Row) {
      if (typeof row.recipientUserId === 'string' && typeof row.messageId === 'string') {
        persistedRecipients.push(row)
      }
      return em
    },
    flush: jest.fn(async () => {}),
  }

  return { em, remember, persistedRecipients }
}

function seedConversation() {
  const store = createStore()
  store.remember(Message, {
    id: messageId,
    threadId: messageId,
    parentMessageId: null,
    senderUserId: senderId,
    organizationId,
    tenantId,
    deletedAt: null,
    isDraft: false,
    type: 'default',
    visibility: 'internal',
    sourceEntityType: null,
    sourceEntityId: null,
    externalEmail: null,
    externalName: null,
    subject: 'Quarterly notes',
    body: 'Please review the notes',
    bodyFormat: 'text',
    priority: 'normal',
    status: 'sent',
    sentAt,
    createdAt: sentAt,
    updatedAt: sentAt,
    actionData: null,
    actionTaken: null,
    actionTakenAt: null,
    actionTakenByUserId: null,
  })
  store.remember(MessageRecipient, {
    messageId,
    recipientUserId: toId,
    recipientType: 'to',
    status: 'unread',
    readAt: null,
    deletedAt: null,
  })
  store.remember(MessageRecipient, {
    messageId,
    recipientUserId: ccId,
    recipientType: 'cc',
    status: 'unread',
    readAt: null,
    deletedAt: null,
  })
  store.remember(MessageRecipient, {
    messageId,
    recipientUserId: bccId,
    recipientType: 'bcc',
    status: 'read',
    readAt: bccReadAt,
    deletedAt: null,
  })
  store.remember(MessageRecipient, {
    messageId,
    recipientUserId: otherBccId,
    recipientType: 'bcc',
    status: 'unread',
    readAt: null,
    deletedAt: null,
  })
  for (const user of [
    { id: senderId, name: 'Sender Person', email: 'sender@example.com' },
    { id: toId, name: 'To Person', email: 'to@example.com' },
    { id: ccId, name: 'Cc Person', email: 'cc@example.com' },
    { id: bccId, name: 'HiddenBccPerson', email: 'hidden-bcc@example.com' },
    { id: otherBccId, name: 'SecondBccPerson', email: 'second-bcc@example.com' },
  ]) {
    store.remember(User, user)
  }
  return store
}

function actAs(store: ReturnType<typeof seedConversation>, userId: string) {
  resolveMessageContextMock.mockResolvedValue({
    ctx: {
      auth: { sub: userId, tenantId, orgId: organizationId, features: ['messages.compose', 'messages.view'] },
      container: {
        resolve: (name: string) => {
          if (name === 'em') return store.em
          if (name === 'commandBus') {
            return {
              execute: async (commandId: string, payload: { input: unknown; ctx: unknown }) => {
                const command = commandRegistry.get(commandId)
                if (!command) throw new Error(`[internal] missing command ${commandId}`)
                const result = await command.execute(payload.input, payload.ctx as never)
                return { result, logEntry: null }
              },
            }
          }
          return null
        },
      },
    },
    scope: { tenantId, organizationId, userId },
  })
}

function textOf(value: unknown): string {
  return JSON.stringify(value)
}

function expectHiddenRecipientsAbsent(value: unknown) {
  const serialized = textOf(value)
  for (const marker of hiddenMarkers) {
    expect(serialized).not.toContain(marker)
  }
}

describe('hidden recipient disclosure', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('hides blind-copy account ids and read status from a To recipient opening the message', async () => {
    const store = seedConversation()
    actAs(store, toId)

    const response = await getMessageDetail(
      new Request(`http://localhost/api/messages/${messageId}`),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(200)
    const payload = await response.json() as {
      recipients?: Array<{ userId?: string; type?: string; status?: string }>
    }
    const recipients = payload.recipients ?? []
    expect(recipients.map((recipient) => recipient.userId).sort()).toEqual([ccId, toId].sort())
    expect(recipients.find((recipient) => recipient.userId === toId)?.type).toBe('to')
    expect(recipients.find((recipient) => recipient.userId === ccId)?.type).toBe('cc')
    expectHiddenRecipientsAbsent(payload)
  })

  it('hides blind-copy account ids when the To recipient loads the message without marking it read', async () => {
    const store = seedConversation()
    actAs(store, toId)

    const response = await getMessageDetail(
      new Request(`http://localhost/api/messages/${messageId}?skipMarkRead=1`),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(200)
    expectHiddenRecipientsAbsent(await response.json())
  })

  it('hides blind-copy account ids and read status from a Cc recipient', async () => {
    const store = seedConversation()
    actAs(store, ccId)

    const response = await getMessageDetail(
      new Request(`http://localhost/api/messages/${messageId}?skipMarkRead=1`),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(200)
    const payload = await response.json() as {
      recipients?: Array<{ userId?: string; type?: string }>
    }
    expect(payload.recipients?.map((recipient) => recipient.userId).sort()).toEqual([ccId, toId].sort())
    expectHiddenRecipientsAbsent(payload)
  })

  it('shows a blind-copy recipient only their own row, not the other hidden recipient', async () => {
    const store = seedConversation()
    actAs(store, bccId)

    const response = await getMessageDetail(
      new Request(`http://localhost/api/messages/${messageId}?skipMarkRead=1`),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(200)
    const payload = await response.json() as {
      recipients?: Array<{ userId?: string; type?: string; status?: string; readAt?: string | null }>
    }
    const ownRow = payload.recipients?.find((recipient) => recipient.userId === bccId)
    expect(ownRow?.type).toBe('bcc')
    expect(ownRow?.status).toBe('read')
    expect(ownRow?.readAt ? new Date(ownRow.readAt).toISOString() : null).toBe(bccReadAt.toISOString())
    const serialized = textOf(payload)
    expect(serialized).not.toContain(otherBccId)
    expect(serialized).not.toContain('SecondBccPerson')
    expect(serialized).not.toContain('second-bcc@example.com')
  })

  it('still returns blind-copy rows and read status to the sender', async () => {
    const store = seedConversation()
    actAs(store, senderId)

    const response = await getMessageDetail(
      new Request(`http://localhost/api/messages/${messageId}?skipMarkRead=1`),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(200)
    const payload = await response.json() as {
      recipients?: Array<{ userId?: string; type?: string; status?: string; readAt?: string | null }>
    }
    const hidden = payload.recipients?.find((recipient) => recipient.userId === bccId)
    const otherHidden = payload.recipients?.find((recipient) => recipient.userId === otherBccId)
    expect(hidden?.type).toBe('bcc')
    expect(hidden?.status).toBe('read')
    expect(hidden?.readAt ? new Date(hidden.readAt).toISOString() : null).toBe(bccReadAt.toISOString())
    expect(otherHidden?.type).toBe('bcc')
    expect(otherHidden?.status).toBe('unread')
  })

  it('does not disclose blind-copy recipients to someone who is not on the message', async () => {
    const store = seedConversation()
    actAs(store, outsiderId)

    const response = await getMessageDetail(
      new Request(`http://localhost/api/messages/${messageId}`),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(403)
    expectHiddenRecipientsAbsent(await response.json())
  })

  it('omits blind-copy identities from the forward preview a To or Cc recipient receives', async () => {
    for (const actorId of [toId, ccId]) {
      const store = seedConversation()
      actAs(store, actorId)
      const response = await getForwardPreview(
        new Request(`http://localhost/api/messages/${messageId}/forward-preview`),
        { params: { id: messageId } },
      )
      expect(response.status).toBe(200)
      expectHiddenRecipientsAbsent(await response.json())
    }
  })

  it('omits the other blind-copy recipient from a blind-copy recipient forward preview', async () => {
    const store = seedConversation()
    actAs(store, bccId)

    const response = await getForwardPreview(
      new Request(`http://localhost/api/messages/${messageId}/forward-preview`),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(200)
    const serialized = textOf(await response.json())
    expect(serialized).not.toContain(otherBccId)
    expect(serialized).not.toContain('SecondBccPerson')
    expect(serialized).not.toContain('second-bcc@example.com')
  })

  it('does not copy blind-copy recipients onto a reply-all from a visible participant', async () => {
    const store = seedConversation()
    const capturedResults: Array<{ recipientUserIds?: string[] }> = []
    resolveMessageContextMock.mockResolvedValue({
      ctx: {
        auth: { sub: toId, tenantId, orgId: organizationId, features: ['messages.compose'] },
        container: {
          resolve: (name: string) => {
            if (name === 'em') return store.em
            if (name === 'commandBus') {
              return {
                execute: async (commandId: string, payload: { input: unknown; ctx: unknown }) => {
                  const command = commandRegistry.get(commandId)
                  if (!command) throw new Error(`[internal] missing command ${commandId}`)
                  const result = await command.execute(payload.input, payload.ctx as never) as {
                    recipientUserIds?: string[]
                  }
                  capturedResults.push(result)
                  return { result, logEntry: null }
                },
              }
            }
            return null
          },
        },
      },
      scope: { tenantId, organizationId, userId: toId },
    })

    const response = await postReply(
      new Request(`http://localhost/api/messages/${messageId}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body: 'Following up on the notes', replyAll: true }),
      }),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(201)
    const created = await response.json() as { id?: string }
    expect(typeof created.id).toBe('string')
    const addressedIds = capturedResults[0]?.recipientUserIds ?? []
    expect(addressedIds).not.toContain(bccId)
    expect(addressedIds).not.toContain(otherBccId)
    const copiedIds = store.persistedRecipients.map((row) => row.recipientUserId)
    expect(copiedIds).not.toContain(bccId)
    expect(copiedIds).not.toContain(otherBccId)

    actAs(store, ccId)
    const detail = await getMessageDetail(
      new Request(`http://localhost/api/messages/${created.id}?skipMarkRead=1`),
      { params: { id: created.id as string } },
    )
    expect(detail.status).toBe(200)
    expectHiddenRecipientsAbsent(await detail.json())
  })
})
