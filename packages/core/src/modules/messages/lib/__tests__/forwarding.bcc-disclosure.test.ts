import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { GET as getForwardPreview } from '@open-mercato/core/modules/messages/api/[id]/forward-preview/route'
import '@open-mercato/core/modules/messages/commands/messages'
import { Message, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import { buildForwardPreview } from '@open-mercato/core/modules/messages/lib/forwarding'

const resolveMessageContextMock = jest.fn()

jest.mock('@open-mercato/core/modules/messages/lib/routeHelpers', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/messages/lib/routeHelpers')
  return {
    ...actual,
    resolveMessageContext: (...args: unknown[]) => resolveMessageContextMock(...args),
  }
})

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const senderId = '33333333-3333-4333-8333-333333333333'
const toUserId = '44444444-4444-4444-8444-444444444444'
const ccUserId = '55555555-5555-4555-8555-555555555555'
const bccDrewId = '66666666-6666-4666-8666-666666666666'
const bccErinId = '77777777-7777-4777-8777-777777777777'
const bccFranId = '88888888-8888-4888-8888-888888888888'
const bccGaleId = '99999999-9999-4999-8999-999999999999'
const unseenSenderId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const forwardTargetId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const rootMessageId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const childMessageId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const unseenMessageId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const forwardedMessageId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

const sender = { id: senderId, name: 'Sender Ada', email: 'sender.ada@example.test' }
const toUser = { id: toUserId, name: 'To Blair', email: 'to.blair@example.test' }
const ccUser = { id: ccUserId, name: 'Cc Casey', email: 'cc.casey@example.test' }
const bccDrew = { id: bccDrewId, name: 'Bcc Hidden Drew', email: 'bcc.hidden.drew@example.test' }
const bccErin = { id: bccErinId, name: 'Bcc Hidden Erin', email: 'bcc.hidden.erin@example.test' }
const bccFran = { id: bccFranId, name: 'Bcc Hidden Fran', email: 'bcc.hidden.fran@example.test' }
const bccGale = { id: bccGaleId, name: 'Bcc Hidden Gale', email: 'bcc.hidden.gale@example.test' }

const rootBody = 'root-visible-body-token'
const childBody = 'child-visible-body-token'
const unseenBody = 'unseen-message-body-token'

type Row = Record<string, unknown>

type HiddenPerson = { id: string; name: string; email: string }

function matchesWhere(row: Row, where: Record<string, unknown>): boolean {
  for (const [key, expected] of Object.entries(where)) {
    if (key === '$and' && Array.isArray(expected)) {
      if (!expected.every((part) => isRecord(part) && matchesWhere(row, part))) return false
      continue
    }
    if (key === '$or' && Array.isArray(expected)) {
      if (!expected.some((part) => isRecord(part) && matchesWhere(row, part))) return false
      continue
    }
    if (key === '$not') {
      if (isRecord(expected) && matchesWhere(row, expected)) return false
      continue
    }
    if (!matchesValue(row[key], expected)) return false
  }
  return true
}

function matchesValue(actual: unknown, expected: unknown): boolean {
  if (isRecord(expected)) {
    if ('$in' in expected) return Array.isArray(expected.$in) && expected.$in.includes(actual)
    if ('$nin' in expected) return Array.isArray(expected.$nin) && !expected.$nin.includes(actual)
    if ('$ne' in expected) return actual !== expected.$ne
    if ('$eq' in expected) return actual === expected.$eq
    return false
  }
  return actual === expected
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
}

function createMailbox() {
  const messages: Row[] = [
    {
      id: rootMessageId,
      threadId: rootMessageId,
      parentMessageId: null,
      senderUserId: senderId,
      subject: 'Quarterly notes',
      body: rootBody,
      bodyFormat: 'text',
      type: 'default',
      visibility: 'internal',
      priority: 'normal',
      sentAt: new Date('2026-03-01T10:00:00.000Z'),
      createdAt: new Date('2026-03-01T10:00:00.000Z'),
      tenantId,
      organizationId,
      deletedAt: null,
      isDraft: false,
      sourceEntityType: null,
      sourceEntityId: null,
      externalEmail: null,
      externalName: null,
    },
    {
      id: unseenMessageId,
      threadId: rootMessageId,
      parentMessageId: rootMessageId,
      senderUserId: unseenSenderId,
      subject: 'Unseen side message',
      body: unseenBody,
      bodyFormat: 'text',
      type: 'default',
      visibility: 'internal',
      priority: 'normal',
      sentAt: new Date('2026-03-01T11:00:00.000Z'),
      createdAt: new Date('2026-03-01T11:00:00.000Z'),
      tenantId,
      organizationId,
      deletedAt: null,
      isDraft: false,
    },
    {
      id: childMessageId,
      threadId: rootMessageId,
      parentMessageId: rootMessageId,
      senderUserId: senderId,
      subject: 'Quarterly notes',
      body: childBody,
      bodyFormat: 'text',
      type: 'default',
      visibility: 'internal',
      priority: 'normal',
      sentAt: new Date('2026-03-01T12:00:00.000Z'),
      createdAt: new Date('2026-03-01T12:00:00.000Z'),
      tenantId,
      organizationId,
      deletedAt: null,
      isDraft: false,
      sourceEntityType: null,
      sourceEntityId: null,
      externalEmail: null,
      externalName: null,
    },
  ]
  const recipients: Row[] = [
    { id: 'r-root-to', messageId: rootMessageId, recipientUserId: toUserId, recipientType: 'to', deletedAt: null },
    { id: 'r-root-cc', messageId: rootMessageId, recipientUserId: ccUserId, recipientType: 'cc', deletedAt: null },
    { id: 'r-root-bcc', messageId: rootMessageId, recipientUserId: bccFranId, recipientType: 'bcc', deletedAt: null },
    { id: 'r-child-to', messageId: childMessageId, recipientUserId: toUserId, recipientType: 'to', deletedAt: null },
    { id: 'r-child-cc', messageId: childMessageId, recipientUserId: ccUserId, recipientType: 'cc', deletedAt: null },
    { id: 'r-child-bcc-drew', messageId: childMessageId, recipientUserId: bccDrewId, recipientType: 'bcc', deletedAt: null },
    { id: 'r-child-bcc-erin', messageId: childMessageId, recipientUserId: bccErinId, recipientType: 'bcc', deletedAt: null },
    { id: 'r-unseen-to', messageId: unseenMessageId, recipientUserId: unseenSenderId, recipientType: 'to', deletedAt: null },
    { id: 'r-unseen-bcc', messageId: unseenMessageId, recipientUserId: bccGaleId, recipientType: 'bcc', deletedAt: null },
  ]
  const users: Row[] = [sender, toUser, ccUser, bccDrew, bccErin, bccFran, bccGale].map((person) => ({
    ...person,
    tenantId,
    organizationId,
    deletedAt: null,
  }))

  const rowsFor = (entity: unknown): Row[] => {
    if (entity === Message) return messages
    if (entity === MessageRecipient) return recipients
    if (entity === User) return users
    return []
  }

  const createdMessages: Row[] = []

  const em = {
    async find(entity: unknown, where: Record<string, unknown>) {
      return rowsFor(entity).filter((row) => matchesWhere(row, where ?? {}))
    },
    async findOne(entity: unknown, where: Record<string, unknown>) {
      const rows = await em.find(entity, where)
      return rows[0] ?? null
    },
    fork() {
      return em
    },
    async transactional(callback: (trx: {
      create: (entity: unknown, data: Row) => Row
      persist: () => unknown
      flush: () => Promise<void>
    }) => Promise<void>) {
      const trx = {
        create(entity: unknown, data: Row) {
          const row = { id: forwardedMessageId, ...data }
          if (entity === Message) createdMessages.push(row)
          return row
        },
        persist() {
          return trx
        },
        async flush() {},
      }
      await callback(trx)
    },
  }

  return { em, createdMessages }
}

function previewText(preview: { subject: string; body: string }): string {
  return `${preview.subject}\n${preview.body}`
}

function expectHiddenPeopleAbsent(text: string, people: HiddenPerson[]) {
  for (const person of people) {
    expect(text).not.toContain(person.email)
    expect(text).not.toContain(person.name)
    expect(text).not.toContain(person.id)
  }
}

function expectVisibleParticipants(text: string) {
  expect(text).toContain(rootBody)
  expect(text).toContain(childBody)
  expect(text).toContain(sender.email)
  expect(text).toContain(toUser.email)
  expect(text).toContain(ccUser.email)
  expect(text).not.toContain(unseenBody)
}

const concealedFromOrdinaryRecipients = [bccDrew, bccErin, bccFran, bccGale]

describe('forward preview conceals blind-copy identities', () => {
  it('omits other blind-copy names and emails from a To recipient preview of the visible thread', async () => {
    const { em } = createMailbox()
    const child = (await em.findOne(Message, { id: childMessageId })) as unknown as Message

    const preview = await buildForwardPreview(em as never, {
      tenantId,
      organizationId,
      userId: toUserId,
    }, child)

    const text = previewText(preview)
    expectVisibleParticipants(text)
    expectHiddenPeopleAbsent(text, concealedFromOrdinaryRecipients)
  })

  it('omits other blind-copy names and emails from a Cc recipient preview of the visible thread', async () => {
    const { em } = createMailbox()
    const child = (await em.findOne(Message, { id: childMessageId })) as unknown as Message

    const preview = await buildForwardPreview(em as never, {
      tenantId,
      organizationId,
      userId: ccUserId,
    }, child)

    const text = previewText(preview)
    expectVisibleParticipants(text)
    expectHiddenPeopleAbsent(text, concealedFromOrdinaryRecipients)
  })

  it('omits every other blind-copy identity when the viewer is themselves a blind-copy recipient', async () => {
    const { em } = createMailbox()
    const child = (await em.findOne(Message, { id: childMessageId })) as unknown as Message

    const preview = await buildForwardPreview(em as never, {
      tenantId,
      organizationId,
      userId: bccDrewId,
    }, child)

    const text = previewText(preview)
    expect(text).toContain(childBody)
    expect(text).toContain(toUser.email)
    expect(text).toContain(ccUser.email)
    expect(text).not.toContain(unseenBody)
    expectHiddenPeopleAbsent(text, [bccErin, bccFran, bccGale])
  })

  it('returns a forward preview to a To recipient without blind-copy names or emails', async () => {
    const { em } = createMailbox()
    resolveMessageContextMock.mockResolvedValue({
      ctx: {
        container: {
          resolve: (name: string) => (name === 'em' ? em : null),
        },
      },
      scope: {
        tenantId,
        organizationId,
        userId: toUserId,
      },
    })

    const response = await getForwardPreview(new Request('http://localhost/api/messages/' + childMessageId + '/forward-preview'), {
      params: { id: childMessageId },
    })

    expect(response.status).toBe(200)
    const payload = await response.json() as { subject: string; body: string }
    const text = previewText(payload)
    expectVisibleParticipants(text)
    expectHiddenPeopleAbsent(text, concealedFromOrdinaryRecipients)
  })

  it('stores a forwarded message whose generated body does not disclose blind-copy identities', async () => {
    const command = commandRegistry.get('messages.messages.forward')
    expect(command).toBeTruthy()
    const { em, createdMessages } = createMailbox()

    await command!.execute(
      {
        messageId: childMessageId,
        recipients: [{ userId: forwardTargetId, type: 'to' }],
        includeAttachments: false,
        sendViaEmail: false,
        tenantId,
        organizationId,
        userId: toUserId,
      },
      {
        container: {
          resolve: (name: string) => (name === 'em' ? em : null),
        } as never,
        auth: { sub: toUserId, tenantId, orgId: organizationId } as never,
        organizationScope: null,
        selectedOrganizationId: organizationId,
        organizationIds: [organizationId],
      },
    )

    expect(createdMessages).toHaveLength(1)
    const storedBody = String(createdMessages[0]?.body ?? '')
    expect(storedBody).toContain(childBody)
    expect(storedBody).toContain(rootBody)
    expect(storedBody).toContain(toUser.email)
    expect(storedBody).toContain(ccUser.email)
    expect(storedBody).not.toContain(unseenBody)
    expectHiddenPeopleAbsent(storedBody, concealedFromOrdinaryRecipients)
  })
})
