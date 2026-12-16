import { randomUUID } from 'node:crypto'
import { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import { Message, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import {
  getMessageAttachments,
  getMessageEmailAttachments,
} from '@open-mercato/core/modules/messages/lib/attachments'
import { MESSAGE_ATTACHMENT_ENTITY_ID } from '@open-mercato/core/modules/messages/lib/constants'

process.env.TENANT_DATA_ENCRYPTION = 'false'

/**
 * In-memory stand-in for the EntityManager methods these handlers call.
 * Filter operators match the MikroORM conditions the handlers pass through:
 * equality (including null), `$in`, `$nin`, and `$or` (AND across keys).
 * `find` returns the stored row objects, so a later write to `entityId` /
 * `recordId` is the same row a second lookup would see.
 */
const ROW_ENTITY = Symbol('rowEntity')

type MemoryRow = Record<string, unknown> & { id: string }

type RegisteredCommand = {
  id: string
  execute: (input: unknown, ctx: unknown) => Promise<unknown>
}

const registeredCommands = new Map<string, RegisteredCommand>()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand: (command: RegisteredCommand) => {
    registeredCommands.set(command.id, command)
  },
}))

jest.mock('@open-mercato/core/modules/messages/events', () => ({
  emitMessagesEvent: jest.fn(async () => undefined),
}))

const routeBridge: {
  database: MemoryDatabase | null
  tenantId: string
  organizationId: string | null
  userId: string
  features: string[]
} = {
  database: null,
  tenantId: '',
  organizationId: null,
  userId: '',
  features: [],
}

jest.mock('@open-mercato/core/modules/messages/lib/routeHelpers', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/messages/lib/routeHelpers')
  return {
    ...actual,
    resolveMessageContext: async () => {
      const database = routeBridge.database
      if (!database) throw new Error('route bridge database is not set')
      const em = database.em()
      const container = {
        hasRegistration: (name: string) => name === 'em' || name === 'commandBus' || name === 'eventBus' || name === 'rbacService',
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'commandBus') return createCommandBus()
          if (name === 'eventBus') return { emitEvent: async () => undefined }
          if (name === 'rbacService') {
            return {
              userHasAllFeatures: async (_userId: string, required: string[]) => (
                required.every((feature) => routeBridge.features.includes(feature))
              ),
            }
          }
          throw new Error(`Unknown dependency: ${name}`)
        },
      }
      return {
        ctx: {
          auth: {
            sub: routeBridge.userId,
            tenantId: routeBridge.tenantId,
            orgId: routeBridge.organizationId,
            features: [...routeBridge.features],
          },
          container,
        },
        scope: {
          tenantId: routeBridge.tenantId,
          organizationId: routeBridge.organizationId,
          userId: routeBridge.userId,
        },
      }
    },
  }
})

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORGANIZATION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const OTHER_ORGANIZATION_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const OTHER_TENANT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const ATTACKER_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const RECIPIENT_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const CUSTOMER_ENTITY_ID = 'customers:person'
const LIBRARY_ENTITY_ID = 'attachments:library'

function filterSelectsId(where: unknown, id: string): boolean {
  if (!isPlainRecord(where)) return false
  const idFilter = where.id
  if (typeof idFilter === 'string') return idFilter === id
  if (!isPlainRecord(idFilter) || !Array.isArray(idFilter.$in)) return false
  return idFilter.$in.includes(id)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
}

function matchesFilter(row: MemoryRow, where: unknown): boolean {
  if (!isPlainRecord(where)) return true
  for (const [key, expected] of Object.entries(where)) {
    if (key === '$or') {
      if (!Array.isArray(expected) || !expected.some((branch) => matchesFilter(row, branch))) return false
      continue
    }
    if (key === '$and') {
      if (!Array.isArray(expected) || !expected.every((branch) => matchesFilter(row, branch))) return false
      continue
    }
    const actual = row[key]
    if (isPlainRecord(expected)) {
      if ('$in' in expected) {
        const list = expected.$in
        if (!Array.isArray(list) || !list.includes(actual)) return false
        continue
      }
      if ('$nin' in expected) {
        const list = expected.$nin
        if (Array.isArray(list) && list.includes(actual)) return false
        continue
      }
    }
    if (expected === null) {
      if (actual !== null && actual !== undefined) return false
      continue
    }
    if (actual !== expected) return false
  }
  return true
}

class MemoryDatabase {
  private rows: MemoryRow[] = []
  private depth = 0
  private snapshots: Array<Array<{ row: MemoryRow, copy: Record<string, unknown> }>> = []
  private idSelections = 0
  /**
   * On the second lookup of `swapTargetId`, return `swapWith` instead of the
   * row that the first lookup returned. A check that authorizes the first row
   * and then writes whatever the next lookup returns will move `swapWith`.
   */
  swapTargetId: string | null = null
  swapWith: MemoryRow | null = null

  em() {
    const database = this
    const em = {
      fork: () => database.em(),
      getMetadata: () => ({ find: () => undefined }),
      isInTransaction: () => database.depth > 0,
      async begin() {
        database.begin()
      },
      async commit() {
        database.commit()
      },
      async rollback() {
        database.rollback()
      },
      async transactional(work: (trx: typeof em) => Promise<unknown>) {
        database.begin()
        try {
          const result = await work(em)
          database.commit()
          return result
        } catch (error) {
          database.rollback()
          throw error
        }
      },
      create(entity: Function, data: Record<string, unknown>) {
        const row = {
          id: typeof data.id === 'string' ? data.id : randomUUID(),
          deletedAt: null,
          ...data,
        } as MemoryRow
        Object.defineProperty(row, ROW_ENTITY, { value: entity, enumerable: false })
        return row
      },
      persist(row: MemoryRow) {
        if (!database.rows.includes(row)) database.rows.push(row)
        return em
      },
      async flush() {},
      async find(entity: Function, where: unknown) {
        if (
          entity === Attachment
          && database.swapWith
          && database.swapTargetId
          && filterSelectsId(where, database.swapTargetId)
        ) {
          database.idSelections += 1
          if (database.idSelections >= 2) return [database.swapWith]
        }
        return database.rows.filter((row) => row[ROW_ENTITY] === entity && matchesFilter(row, where))
      },
      async findOne(entity: Function, where: unknown) {
        const rows = await em.find(entity, where)
        return rows[0] ?? null
      },
      async nativeDelete(entity: Function, where: unknown) {
        database.rows = database.rows.filter((row) => !(row[ROW_ENTITY] === entity && matchesFilter(row, where)))
      },
    }
    return em
  }

  insert(entity: Function, data: Record<string, unknown>): MemoryRow {
    const row = this.em().create(entity, data)
    this.rows.push(row)
    return row
  }

  begin() {
    this.depth += 1
    this.snapshots.push(this.rows.map((row) => ({ row, copy: { ...row } })))
  }

  commit() {
    this.depth = Math.max(0, this.depth - 1)
    this.snapshots.pop()
  }

  rollback() {
    const snapshot = this.snapshots.pop()
    this.depth = Math.max(0, this.depth - 1)
    if (!snapshot) return
    const kept = new Set(snapshot.map((item) => item.row))
    for (const item of snapshot) {
      const keys = new Set([...Object.keys(item.row), ...Object.keys(item.copy)])
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(item.copy, key)) item.row[key] = item.copy[key]
        else delete item.row[key]
      }
    }
    this.rows = this.rows.filter((row) => kept.has(row))
  }

  attachment(id: string): MemoryRow | undefined {
    return this.rows.find((row) => row[ROW_ENTITY] === Attachment && row.id === id)
  }

  attachmentsWithStorage(storagePath: string): MemoryRow[] {
    return this.rows.filter((row) => row[ROW_ENTITY] === Attachment && row.storagePath === storagePath)
  }
}

function createCommandBus() {
  return {
    async execute(commandId: string, options: { input: unknown, ctx: unknown }) {
      const command = registeredCommands.get(commandId)
      if (!command) throw new Error(`Unknown command: ${commandId}`)
      const result = await command.execute(options.input, options.ctx)
      return { result, logEntry: null }
    },
  }
}

function bindRoute(database: MemoryDatabase, features: string[]) {
  routeBridge.database = database
  routeBridge.tenantId = TENANT_ID
  routeBridge.organizationId = ORGANIZATION_ID
  routeBridge.userId = ATTACKER_ID
  routeBridge.features = features
}

function jsonRequest(url: string, method: string, body: unknown): Request {
  return new Request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function seedMessage(database: MemoryDatabase, overrides: Record<string, unknown> = {}): MemoryRow {
  return database.insert(Message, {
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    senderUserId: ATTACKER_ID,
    type: 'default',
    subject: 'Existing subject',
    body: 'Existing body',
    bodyFormat: 'text',
    priority: 'normal',
    status: 'sent',
    isDraft: false,
    deletedAt: null,
    visibility: 'internal',
    sendViaEmail: false,
    ...overrides,
  })
}

function seedAttachment(database: MemoryDatabase, overrides: Record<string, unknown> = {}): MemoryRow {
  const id = typeof overrides.id === 'string' ? overrides.id : randomUUID()
  return database.insert(Attachment, {
    id,
    entityId: CUSTOMER_ENTITY_ID,
    recordId: randomUUID(),
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    fileName: `record-${id}.pdf`,
    mimeType: 'application/pdf',
    fileSize: 128,
    storageDriver: 'local',
    storagePath: `tenant/${TENANT_ID}/records/${id}.pdf`,
    storageMetadata: null,
    url: `/files/${id}`,
    partitionCode: 'customers',
    ...overrides,
  })
}

async function readJsonBody(response: Response): Promise<{ id?: string }> {
  const text = await response.text()
  if (response.status >= 500) {
    throw new Error(`handler failed: ${response.status} ${text}`)
  }
  if (!text) return {}
  return JSON.parse(text) as { id?: string }
}

type AttachmentBinding = {
  id: string
  entityId: unknown
  recordId: unknown
  organizationId: unknown
  storagePath: unknown
}

function remember(row: MemoryRow): AttachmentBinding {
  return {
    id: row.id,
    entityId: row.entityId,
    recordId: row.recordId,
    organizationId: row.organizationId ?? null,
    storagePath: row.storagePath,
  }
}

async function assertFileStayedOnOriginalRecord(database: MemoryDatabase, victim: AttachmentBinding, messageId?: string) {
  const current = database.attachment(victim.id)
  expect(current).toBeTruthy()
  expect(current?.entityId).toBe(victim.entityId)
  expect(current?.recordId).toBe(victim.recordId)
  expect(current?.organizationId ?? null).toBe(victim.organizationId ?? null)

  const copies = database.attachmentsWithStorage(String(victim.storagePath)).filter((row) => row.id !== victim.id)
  expect(copies).toEqual([])

  if (!messageId) return

  const listed = await getMessageAttachments(
    database.em() as never,
    messageId,
    ORGANIZATION_ID,
    TENANT_ID,
  )
  expect(listed.some((item) => item.id === victim.id)).toBe(false)

  const emailed = await getMessageEmailAttachments(
    database.em() as never,
    messageId,
    ORGANIZATION_ID,
    TENANT_ID,
  )
  expect(emailed.some((item) => item.storagePath === victim.storagePath)).toBe(false)
}

type RouteHandler = (req: Request, ctx?: { params: { id: string } }) => Promise<Response>

const handlers: {
  compose: RouteHandler | null
  updateDraft: RouteHandler | null
  reply: RouteHandler | null
  linkDraft: RouteHandler | null
} = {
  compose: null,
  updateDraft: null,
  reply: null,
  linkDraft: null,
}

describe('message attachment relink authorization', () => {
  beforeAll(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    require('@open-mercato/core/modules/messages/commands/messages')
    handlers.compose = require('@open-mercato/core/modules/messages/api/route').POST
    handlers.updateDraft = require('@open-mercato/core/modules/messages/api/[id]/route').PATCH
    handlers.reply = require('@open-mercato/core/modules/messages/api/[id]/reply/route').POST
    handlers.linkDraft = require('@open-mercato/core/modules/messages/api/[id]/attachments/route').POST
  })

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
  })

  it('does not move another record\'s file onto a draft the caller composes with messages.compose', async () => {
    const database = new MemoryDatabase()
    const victim = remember(seedAttachment(database))
    bindRoute(database, ['messages.compose'])

    const response = await handlers.compose!(jsonRequest('http://localhost/api/messages', 'POST', {
      isDraft: true,
      attachmentIds: [victim.id],
    }))
    const body = await readJsonBody(response)

    await assertFileStayedOnOriginalRecord(database, victim, body.id)
  })

  it('does not expose another record\'s file through the email attachment loader when compose is allowed to email', async () => {
    const database = new MemoryDatabase()
    const victim = remember(seedAttachment(database))
    bindRoute(database, ['messages.compose', 'messages.email'])

    const response = await handlers.compose!(jsonRequest('http://localhost/api/messages', 'POST', {
      recipients: [{ userId: RECIPIENT_ID, type: 'to' }],
      subject: 'Please review',
      body: 'See attached',
      sendViaEmail: true,
      attachmentIds: [victim.id],
    }))
    const body = await readJsonBody(response)

    await assertFileStayedOnOriginalRecord(database, victim, body.id)
  })

  it('does not move library files onto a message when compose supplies their record id', async () => {
    const database = new MemoryDatabase()
    const libraryRecordId = `composer:${randomUUID()}`
    const victim = remember(seedAttachment(database, {
      entityId: LIBRARY_ENTITY_ID,
      recordId: libraryRecordId,
      partitionCode: 'messages',
    }))
    bindRoute(database, ['messages.compose'])

    const response = await handlers.compose!(jsonRequest('http://localhost/api/messages', 'POST', {
      isDraft: true,
      attachmentRecordId: libraryRecordId,
    }))
    const body = await readJsonBody(response)

    await assertFileStayedOnOriginalRecord(database, victim, body.id)
  })

  it('does not move another record\'s file when the caller replies with messages.compose', async () => {
    const database = new MemoryDatabase()
    const original = seedMessage(database, { senderUserId: RECIPIENT_ID, subject: 'Hello' })
    database.insert(MessageRecipient, {
      messageId: original.id,
      recipientUserId: ATTACKER_ID,
      recipientType: 'to',
      status: 'unread',
      deletedAt: null,
    })
    const victim = remember(seedAttachment(database))
    bindRoute(database, ['messages.compose'])

    const response = await handlers.reply!(
      jsonRequest(`http://localhost/api/messages/${original.id}/reply`, 'POST', {
        body: 'Taking this file',
        recipients: [{ userId: RECIPIENT_ID, type: 'to' }],
        attachmentIds: [victim.id],
      }),
      { params: { id: original.id } },
    )
    const body = await readJsonBody(response)

    await assertFileStayedOnOriginalRecord(database, victim, body.id)
  })

  it('does not move library files when a reply supplies their record id', async () => {
    const database = new MemoryDatabase()
    const original = seedMessage(database, { senderUserId: RECIPIENT_ID, subject: 'Hello' })
    database.insert(MessageRecipient, {
      messageId: original.id,
      recipientUserId: ATTACKER_ID,
      recipientType: 'to',
      status: 'unread',
      deletedAt: null,
    })
    const libraryRecordId = `composer:${randomUUID()}`
    const victim = remember(seedAttachment(database, {
      entityId: LIBRARY_ENTITY_ID,
      recordId: libraryRecordId,
    }))
    bindRoute(database, ['messages.compose'])

    const response = await handlers.reply!(
      jsonRequest(`http://localhost/api/messages/${original.id}/reply`, 'POST', {
        body: 'Taking the library file',
        recipients: [{ userId: RECIPIENT_ID, type: 'to' }],
        attachmentRecordId: libraryRecordId,
      }),
      { params: { id: original.id } },
    )
    const body = await readJsonBody(response)

    await assertFileStayedOnOriginalRecord(database, victim, body.id)
  })

  it('does not move another record\'s file when the caller updates their draft', async () => {
    const database = new MemoryDatabase()
    const draft = seedMessage(database, { isDraft: true, status: 'draft', subject: 'Draft', body: 'Body' })
    const victim = remember(seedAttachment(database))
    bindRoute(database, ['messages.compose'])

    const response = await handlers.updateDraft!(
      jsonRequest(`http://localhost/api/messages/${draft.id}`, 'PATCH', {
        attachmentIds: [victim.id],
      }),
      { params: { id: draft.id } },
    )
    const body = await readJsonBody(response)

    await assertFileStayedOnOriginalRecord(database, victim, body.id ?? draft.id)
  })

  it('does not move another record\'s file when the caller links it to a draft with messages.attach_files', async () => {
    const database = new MemoryDatabase()
    const draft = seedMessage(database, { isDraft: true, status: 'draft' })
    const victim = remember(seedAttachment(database))
    bindRoute(database, ['messages.attach_files'])

    const response = await handlers.linkDraft!(
      jsonRequest(`http://localhost/api/messages/${draft.id}/attachments`, 'POST', {
        attachmentIds: [victim.id],
      }),
      { params: { id: draft.id } },
    )

    await readJsonBody(response)
    await assertFileStayedOnOriginalRecord(database, victim, draft.id)
  })

  it('does not take a same-tenant file whose organization id is null', async () => {
    const database = new MemoryDatabase()
    const victim = remember(seedAttachment(database, { organizationId: null }))
    bindRoute(database, ['messages.compose'])

    const response = await handlers.compose!(jsonRequest('http://localhost/api/messages', 'POST', {
      isDraft: true,
      attachmentIds: [victim.id],
    }))
    const body = await readJsonBody(response)

    await assertFileStayedOnOriginalRecord(database, victim, body.id)
  })

  it('leaves a file from another organization on its original record', async () => {
    const database = new MemoryDatabase()
    const victim = remember(seedAttachment(database, { organizationId: OTHER_ORGANIZATION_ID }))
    bindRoute(database, ['messages.compose'])

    const response = await handlers.compose!(jsonRequest('http://localhost/api/messages', 'POST', {
      isDraft: true,
      attachmentIds: [victim.id],
    }))
    const body = await readJsonBody(response)

    await assertFileStayedOnOriginalRecord(database, victim, body.id)
  })

  it('leaves a file from another tenant on its original record', async () => {
    const database = new MemoryDatabase()
    const victim = remember(seedAttachment(database, { tenantId: OTHER_TENANT_ID }))
    bindRoute(database, ['messages.compose'])

    const response = await handlers.compose!(jsonRequest('http://localhost/api/messages', 'POST', {
      isDraft: true,
      attachmentIds: [victim.id],
    }))
    const body = await readJsonBody(response)

    await assertFileStayedOnOriginalRecord(database, victim, body.id)
  })

  it('keeps a file that is already attached to the caller\'s own draft', async () => {
    const database = new MemoryDatabase()
    const draft = seedMessage(database, { isDraft: true, status: 'draft', subject: 'Draft', body: 'Body' })
    const own = seedAttachment(database, {
      entityId: MESSAGE_ATTACHMENT_ENTITY_ID,
      recordId: draft.id,
      partitionCode: 'messages',
    })
    bindRoute(database, ['messages.compose'])

    const response = await handlers.updateDraft!(
      jsonRequest(`http://localhost/api/messages/${draft.id}`, 'PATCH', {
        attachmentIds: [own.id],
      }),
      { params: { id: draft.id } },
    )

    await readJsonBody(response)
    const current = database.attachment(own.id)
    expect(current?.entityId).toBe(MESSAGE_ATTACHMENT_ENTITY_ID)
    expect(current?.recordId).toBe(draft.id)
    const listed = await getMessageAttachments(database.em() as never, draft.id, ORGANIZATION_ID, TENANT_ID)
    expect(listed.map((item) => item.id)).toContain(own.id)
  })

  it('does not move a different file than the one named when attachment lookup runs again', async () => {
    const database = new MemoryDatabase()
    const victim = remember(seedAttachment(database))
    const protectedRecordId = randomUUID()
    const protectedLive = seedAttachment(database, {
      entityId: CUSTOMER_ENTITY_ID,
      recordId: protectedRecordId,
    })
    const protectedFile = remember(protectedLive)
    database.swapTargetId = victim.id
    database.swapWith = protectedLive
    bindRoute(database, ['messages.compose'])

    const response = await handlers.compose!(jsonRequest('http://localhost/api/messages', 'POST', {
      isDraft: true,
      attachmentIds: [victim.id],
    }))
    const body = await readJsonBody(response)

    await assertFileStayedOnOriginalRecord(database, victim, body.id)
    await assertFileStayedOnOriginalRecord(database, protectedFile, body.id)
  })
})
