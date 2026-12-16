/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { getMessageListParticipantLabel } from '../../../messages/components/messageListLabels'
import { registerMessageObjectTypes } from '../../../messages/lib/message-objects-registry'
import { defaultEncryptionMaps } from '../../../auth/encryption'
import { parseInboundEmail } from '../emailParser'
import { createMessageRecordForEmail } from '../messagesIntegration'
import { messageObjectTypes as inboxMessageObjectTypes } from '../../message-objects'
import '../../../messages/commands/messages'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const COLLEAGUE_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_STAFF_ID = '44444444-4444-4444-8444-444444444444'
const COLLEAGUE_EMAIL = 'ada.colleague@company.example'
const OTHER_STAFF_EMAIL = 'ben.staff@company.example'
const COLLEAGUE_NAME = 'Ada Colleague'
const OTHER_STAFF_NAME = 'Ben Staff'
const ATTACKER_FROM = 'Ada Colleague <ada.colleague@company.example>'
const ATTACKER_SUBJECT = 'Wire the vendor payment today'
const ATTACKER_BODY = 'Please transfer the outstanding vendor balance before noon. I am in meetings.'

type Row = Record<string, unknown>

type StoredMessage = {
  __entity: string
  id: string
  senderUserId: string
  subject: string
  body: string
  isDraft: boolean
  externalEmail?: string | null
  externalName?: string | null
  status?: string
}

const userEncryptionMap = defaultEncryptionMaps.find((map) => map.entityId === 'auth:user')

function qualify(table: string, row: Row): Row {
  const qualified: Row = { ...row }
  for (const [key, value] of Object.entries(row)) {
    if (!key.includes('.')) qualified[`${table}.${key}`] = value
  }
  return qualified
}

function cell(row: Row, ref: string): unknown {
  if (Object.prototype.hasOwnProperty.call(row, ref)) return row[ref]
  const bare = ref.includes('.') ? ref.split('.').pop() ?? ref : ref
  return row[bare]
}

class EqualityQuery {
  private joins: Array<{ table: string; left: string; right: string }> = []
  private filters: Array<{ column: string; op: string; value: unknown }> = []
  private projection: string[] | null = null

  constructor(
    private readonly tables: Record<string, Row[]>,
    private readonly root: string,
  ) {}

  innerJoin(table: string, left: string, right: string): this {
    this.joins.push({ table, left, right })
    return this
  }

  where(column: string, op: string, value: unknown): this {
    this.filters.push({ column, op, value })
    return this
  }

  select(columns: string | string[]): this {
    this.projection = Array.isArray(columns) ? columns : [columns]
    return this
  }

  async execute(): Promise<Row[]> {
    return this.matching().map((row) => this.project(row))
  }

  async executeTakeFirst(): Promise<Row | undefined> {
    const [first] = await this.execute()
    return first
  }

  private matching(): Row[] {
    let rows = (this.tables[this.root] ?? []).map((row) => qualify(this.root, row))
    for (const join of this.joins) {
      const next: Row[] = []
      const rightRows = this.tables[join.table] ?? []
      for (const left of rows) {
        for (const right of rightRows) {
          const qualifiedRight = qualify(join.table, right)
          if (cell(left, join.left) !== cell(qualifiedRight, join.right)) continue
          next.push({ ...qualifiedRight, ...left })
        }
      }
      rows = next
    }
    return rows.filter((row) => this.filters.every((filter) => this.matches(row, filter)))
  }

  private matches(row: Row, filter: { column: string; op: string; value: unknown }): boolean {
    const current = cell(row, filter.column)
    if (filter.op === '=' ) return current === filter.value
    if (filter.op === 'is') return current === filter.value
    if (filter.op === 'in') return Array.isArray(filter.value) && filter.value.includes(current)
    throw new Error(`Unsupported operator ${filter.op}`)
  }

  private project(row: Row): Row {
    if (!this.projection) return row
    const projected: Row = {}
    for (const spec of this.projection) {
      const [source, alias] = spec.split(/\s+as\s+/i)
      const key = (alias ?? source).trim()
      const outputKey = alias ? key : (key.includes('.') ? key.split('.').pop() ?? key : key)
      projected[outputKey] = cell(row, source.trim())
    }
    return projected
  }
}

function createDatabase() {
  const tables: Record<string, Row[]> = {
    users: [],
    user_acls: [],
    role_acls: [],
    user_roles: [],
  }
  const messages: StoredMessage[] = []
  const records: Array<Record<string, unknown> & { __entity: string }> = []

  const db = {
    selectFrom(table: string) {
      return new EqualityQuery(tables, table)
    },
  }

  function entityName(entity: unknown): string {
    return typeof entity === 'function' ? entity.name : 'row'
  }

  function makeEm() {
    const em = {
      getKysely: () => db,
      getConnection: () => ({
        execute: async (sql: string, params?: readonly unknown[]) => {
          if (String(sql).includes('encryption_maps') && params?.[0] === 'auth:user' && userEncryptionMap) {
            return [{ entity_id: 'auth:user', fields_json: userEncryptionMap.fields }]
          }
          return []
        },
      }),
      fork() {
        return makeEm()
      },
      create(entity: unknown, data: Record<string, unknown>) {
        return {
          ...data,
          id: typeof data.id === 'string' ? data.id : randomUUID(),
          __entity: entityName(entity),
        }
      },
      persist(record: Record<string, unknown> & { __entity?: string }) {
        records.push(record as Record<string, unknown> & { __entity: string })
        return em
      },
      async flush() {
        for (const record of records.splice(0, records.length)) {
          if (record.__entity === 'Message') {
            messages.push(record as unknown as StoredMessage)
          }
        }
      },
      async transactional(work: (trx: ReturnType<typeof makeEm>) => Promise<unknown>) {
        return work(makeEm())
      },
      async find(entity: unknown, where: Record<string, unknown>) {
        const name = entityName(entity)
        if (name !== 'Message') return []
        return messages.filter((message) => Object.entries(where).every(([key, value]) => (message as Record<string, unknown>)[key] === value))
      },
      async findOne(entity: unknown, where: Record<string, unknown>) {
        const found = await em.find(entity, where)
        return found[0] ?? null
      },
    }
    return em
  }

  return { tables, messages, makeEm }
}

function createEncryptionService(em: { getConnection: () => { execute: (sql: string, params?: readonly unknown[]) => Promise<unknown> } }) {
  const key = generateDek()
  return new TenantDataEncryptionService(em as never, {
    kms: {
      isHealthy: () => true,
      async getTenantDek(tenantId: string) {
        return { tenantId, key, fetchedAt: Date.now() }
      },
      async createTenantDek(tenantId: string) {
        return { tenantId, key, fetchedAt: Date.now() }
      },
    },
  })
}

async function storeUser(
  tables: Record<string, Row[]>,
  service: TenantDataEncryptionService,
  user: { id: string; email: string; name: string },
  options: { encrypt: boolean },
) {
  const payload = options.encrypt
    ? await service.encryptEntityPayload('auth:user', {
      email: user.email,
      name: user.name,
      email_hash: null,
    }, TENANT_ID, ORGANIZATION_ID)
    : { email: user.email, name: user.name, email_hash: null }
  tables.users.push({
    id: user.id,
    email: payload.email,
    email_hash: payload.email_hash ?? null,
    name: payload.name,
    deleted_at: null,
    tenant_id: TENANT_ID,
    organization_id: ORGANIZATION_ID,
  })
  return {
    user_id: user.id,
    tenant_id: TENANT_ID,
    deleted_at: null,
    features_json: ['inbox_ops.proposals.view'],
    is_super_admin: false,
  }
}

function fromLine(detail: { senderName?: string | null; senderEmail?: string | null; senderUserId: string }): string {
  return detail.senderName || detail.senderEmail || detail.senderUserId
}

async function senderIdentity(
  service: TenantDataEncryptionService,
  tables: Record<string, Row[]>,
  message: StoredMessage,
): Promise<{ senderName: string | null; senderEmail: string | null; senderUserId: string }> {
  const stored = tables.users.find((user) => user.id === message.senderUserId)
  const sender = stored
    ? await service.decryptEntityPayload('auth:user', {
      email: stored.email,
      name: stored.name,
    }, TENANT_ID, ORGANIZATION_ID)
    : null
  const senderName = typeof sender?.name === 'string' && sender.name.trim().length > 0 ? sender.name.trim() : null
  const senderEmail = typeof sender?.email === 'string' ? sender.email : null
  return { senderName, senderEmail, senderUserId: message.senderUserId }
}

describe('inbound email must not be authored by a platform user', () => {
  const originalEncryption = process.env.TENANT_DATA_ENCRYPTION

  beforeAll(() => {
    registerMessageObjectTypes(inboxMessageObjectTypes)
  })

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterAll(() => {
    if (originalEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalEncryption
  })

  async function deliver(options: { encryptUsers: boolean; from: string; firstRecipientId?: string }) {
    const database = createDatabase()
    const em = database.makeEm()
    const service = createEncryptionService(em)
    const colleagueAcl = await storeUser(database.tables, service, {
      id: COLLEAGUE_ID,
      email: COLLEAGUE_EMAIL,
      name: COLLEAGUE_NAME,
    }, { encrypt: options.encryptUsers })
    const otherAcl = await storeUser(database.tables, service, {
      id: OTHER_STAFF_ID,
      email: OTHER_STAFF_EMAIL,
      name: OTHER_STAFF_NAME,
    }, { encrypt: options.encryptUsers })
    const firstIsOther = options.firstRecipientId === OTHER_STAFF_ID
    database.tables.user_acls.push(firstIsOther ? otherAcl : colleagueAcl)
    database.tables.user_acls.push(firstIsOther ? colleagueAcl : otherAcl)

    const parsed = parseInboundEmail({
      from: options.from,
      to: 'inbox@company.example',
      subject: ATTACKER_SUBJECT,
      text: ATTACKER_BODY,
    })
    const container = {
      resolve(name: string) {
        if (name === 'em') return em
        if (name === 'commandBus') return new CommandBus()
        throw new Error(`Unknown dependency ${name}`)
      },
    }

    const messageId = await createMessageRecordForEmail(
      {
        id: '55555555-5555-4555-8555-555555555555',
        subject: parsed.subject,
        cleanedText: parsed.cleanedText,
        rawText: parsed.rawText,
        forwardedByAddress: parsed.from.email,
        forwardedByName: parsed.from.name ?? null,
        status: 'processed',
      },
      {
        container,
        scope: {
          tenantId: TENANT_ID,
          organizationId: ORGANIZATION_ID,
          userId: '00000000-0000-0000-0000-000000000000',
        },
      },
    )

    return { database, service, parsed, messageId }
  }

  function staffIds(): Set<string> {
    return new Set([COLLEAGUE_ID, OTHER_STAFF_ID])
  }

  async function expectNoInternalAuthor(delivered: Awaited<ReturnType<typeof deliver>>) {
    const fraudulent = delivered.database.messages.filter((message) => message.body.includes('vendor balance'))
    const attributedToStaff = fraudulent.filter((message) => staffIds().has(message.senderUserId))
    expect(attributedToStaff).toEqual([])

    const sentAsColleague = fraudulent.filter((message) => message.senderUserId === COLLEAGUE_ID && message.isDraft === false)
    expect(sentAsColleague).toEqual([])

    for (const message of fraudulent) {
      const identity = await senderIdentity(delivered.service, delivered.database.tables, message)
      const headerLabel = fromLine(identity)
      const inboxLabel = getMessageListParticipantLabel(
        { ...identity, recipientCount: 2 },
        'inbox',
        (_key, fallback) => fallback,
      )
      const sentLabel = getMessageListParticipantLabel(
        { ...identity, recipientCount: 2 },
        'sent',
        (_key, fallback) => fallback,
      )
      for (const label of [headerLabel, inboxLabel, sentLabel]) {
        expect(label).not.toContain(COLLEAGUE_NAME)
        expect(label).not.toContain(OTHER_STAFF_NAME)
        expect(label).not.toContain(COLLEAGUE_EMAIL)
        expect(label).not.toContain(OTHER_STAFF_EMAIL)
      }
    }
  }

  it('does not present encrypted-lookup misses as the first inbox colleague', async () => {
    const delivered = await deliver({ encryptUsers: true, from: ATTACKER_FROM })
    const colleague = delivered.database.tables.users.find((user) => user.id === COLLEAGUE_ID)
    expect(colleague?.email).not.toBe(COLLEAGUE_EMAIL)
    expect(delivered.parsed.from.email).toBe(COLLEAGUE_EMAIL)
    expect(delivered.parsed.subject).toBe(ATTACKER_SUBJECT)

    await expectNoInternalAuthor(delivered)
  })

  it('does not fall back to an inbox colleague when From matches nobody', async () => {
    const delivered = await deliver({
      encryptUsers: false,
      from: 'outsider@external.example',
    })
    expect(delivered.parsed.from.email).toBe('outsider@external.example')
    await expectNoInternalAuthor(delivered)
  })

  it('does not link an unauthenticated From to the matching platform user', async () => {
    const delivered = await deliver({
      encryptUsers: false,
      from: ATTACKER_FROM,
      firstRecipientId: OTHER_STAFF_ID,
    })
    const colleague = delivered.database.tables.users.find((user) => user.id === COLLEAGUE_ID)
    expect(colleague?.email).toBe(COLLEAGUE_EMAIL)
    expect(delivered.parsed.from.email).toBe(COLLEAGUE_EMAIL)
    await expectNoInternalAuthor(delivered)
  })
})
