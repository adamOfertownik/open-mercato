/** @jest-environment node */

/**
 * A caller whose role grants customer-history read features, whose organization
 * list is empty, and who has no home organization must not receive another
 * organization's activity subjects, bodies, task text, interaction titles, or
 * scheduling titles.
 *
 * The product authorizes that caller (feature check treats a null organization
 * id as in scope) and then omits the organization predicate whenever the
 * resolved organization list is empty. These tests drive the real request
 * context, feature check, and list handlers. They fail while that caller can
 * read the other organization's history.
 */

process.env.TENANT_DATA_ENCRYPTION = 'false'

import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { RoleAcl, User, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { attachTrustedAuthContext, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CustomerActivity, CustomerInteraction, CustomerTodoLink } from '../../../data/entities'
import {
  CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE,
  CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE,
} from '../../../lib/interactionCompatibility'
import { GET as getActivities } from '../route'
import { GET as getInteractions } from '../../interactions/route'
import { GET as getInteractionCounts } from '../../interactions/counts/route'
import { GET as getInteractionConflicts } from '../../interactions/conflicts/route'
import { GET as getTodos } from '../../todos/route'
import { GET as getTasks } from '../../interactions/tasks/route'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_A = '33333333-3333-4333-8333-333333333333'
const ORG_B = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_USER_ID = '66666666-6666-4666-8666-666666666666'
const ROLE_ID = '77777777-7777-4777-8777-777777777777'
const ENTITY_ID = '88888888-8888-4888-8888-888888888888'

const FOREIGN_ACTIVITY_SUBJECT = 'foreign-org-activity-subject'
const FOREIGN_ACTIVITY_BODY = 'foreign-org-activity-body'
const FOREIGN_CANONICAL_TITLE = 'foreign-org-canonical-title'
const FOREIGN_CANONICAL_BODY = 'foreign-org-canonical-body'
const FOREIGN_NOTE_TITLE = 'foreign-org-note-title'
const FOREIGN_NOTE_BODY = 'foreign-org-note-body'
const FOREIGN_TASK_TITLE = 'foreign-org-task-title'
const FOREIGN_TASK_BODY = 'foreign-org-task-body'
const FOREIGN_TODO_TITLE = 'foreign-org-legacy-todo-title'
const FOREIGN_TODO_DESCRIPTION = 'foreign-org-legacy-todo-description'
const FOREIGN_MEETING_TITLE = 'foreign-org-meeting-title'
const PRIVATE_EMAIL_BODY = 'other-user-private-email-body'
const OTHER_TENANT_BODY = 'other-tenant-activity-body'
const HOME_ACTIVITY_BODY = 'home-org-activity-body'

const VIEW_FEATURES = [
  'customers.activities.view',
  'customers.interactions.view',
  'customers.view',
]

type Row = Record<string, unknown>

const harness: {
  container: { resolve: (name: string) => unknown }
  rbac: RbacService
  auth: Exclude<AuthContext, null>
  organizations: string[] | null
  unified: boolean
  activities: Row[]
  interactions: Row[]
  todoLinks: Row[]
  todoRecords: Row[]
} = {
  container: { resolve: () => undefined },
  rbac: null as unknown as RbacService,
  auth: {
    sub: USER_ID,
    tenantId: TENANT_ID,
    orgId: null,
    isSuperAdmin: false,
  },
  organizations: [],
  unified: false,
  activities: [],
  interactions: [],
  todoLinks: [],
  todoRecords: [],
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => harness.container),
}))

function entityName(entity: unknown): string {
  if (typeof entity === 'function') return entity.name
  if (typeof entity === 'string') return entity
  return ''
}

function isEntity(entity: unknown, ctor: { name: string }): boolean {
  return entity === ctor || entityName(entity) === ctor.name
}

function matchesWhere(row: Row, where: unknown): boolean {
  if (!where || typeof where !== 'object') return true
  for (const [key, value] of Object.entries(where as Record<string, unknown>)) {
    if (key === '$or' && Array.isArray(value)) {
      if (!value.some((branch) => matchesWhere(row, branch))) return false
      continue
    }
    if (key === '$and' && Array.isArray(value)) {
      if (!value.every((branch) => matchesWhere(row, branch))) return false
      continue
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const operator = value as Record<string, unknown>
      if ('$in' in operator) {
        const accepted = Array.isArray(operator.$in) ? operator.$in : []
        if (!accepted.includes(row[key])) return false
        continue
      }
      if ('$ne' in operator) {
        if (row[key] === operator.$ne) return false
        continue
      }
    }
    if (value === null) {
      if (row[key] != null) return false
      continue
    }
    if (row[key] !== value) return false
  }
  return true
}

function selectRows(rows: Row[], where: unknown, options?: { offset?: number; limit?: number }): Row[] {
  const matched = rows.filter((row) => matchesWhere(row, where))
  const offset = typeof options?.offset === 'number' ? options.offset : 0
  const limit = typeof options?.limit === 'number' ? options.limit : matched.length
  return matched.slice(offset, offset + limit)
}

function comparable(value: unknown): string | number | null {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed) && value.includes('T')) return new Date(parsed).toISOString()
  }
  if (typeof value === 'number') return value
  if (value == null) return null
  return String(value)
}

function compareSql(left: unknown, op: string, right: unknown): boolean {
  if (op === '=') return left === right
  if (op === '!=') return left !== right
  if (op === 'in') return Array.isArray(right) && right.includes(left)
  if (op === 'not in') return Array.isArray(right) && !right.includes(left)
  if (op === 'is') return right == null ? left == null : left === right
  if (op === 'is not') return right == null ? left != null : left !== right
  if (op === '<' || op === '>') {
    const leftValue = comparable(left)
    const rightValue = comparable(right)
    if (leftValue == null || rightValue == null) return false
    return op === '<' ? leftValue < rightValue : leftValue > rightValue
  }
  return true
}

type SqlPredicate = (row: Row) => boolean

function expressionBuilder(): {
  (column: unknown, op: string, value: unknown): SqlPredicate
  or: (parts: SqlPredicate[]) => SqlPredicate
  and: (parts: SqlPredicate[]) => SqlPredicate
  val: (value: unknown) => SqlPredicate
} {
  const builder = ((column: unknown, op: string, value: unknown) => {
    if (typeof column !== 'string') return () => true
    return (row: Row) => compareSql(row[column], op, value)
  }) as ReturnType<typeof expressionBuilder>
  builder.or = (parts) => (row) => parts.some((part) => part(row))
  builder.and = (parts) => (row) => parts.every((part) => part(row))
  builder.val = (value) => () => Boolean(value)
  return builder
}

class MemoryQuery {
  private predicates: SqlPredicate[] = []
  private limitCount: number | null = null
  private groupColumn: string | null = null

  constructor(
    private readonly table: string,
    private readonly tables: () => Record<string, Row[]>,
  ) {}

  select(): this {
    return this
  }

  where(columnOrCallback: unknown, op?: string, value?: unknown): this {
    if (typeof columnOrCallback === 'function') {
      const compiled = columnOrCallback(expressionBuilder())
      if (typeof compiled === 'function') this.predicates.push(compiled as SqlPredicate)
      return this
    }
    if (typeof columnOrCallback !== 'string' || typeof op !== 'string') {
      this.predicates.push(() => true)
      return this
    }
    this.predicates.push((row) => compareSql(row[columnOrCallback], op, value))
    return this
  }

  limit(count: number): this {
    this.limitCount = count
    return this
  }

  orderBy(): this {
    return this
  }

  groupBy(column: string): this {
    this.groupColumn = column
    return this
  }

  async execute(): Promise<Row[]> {
    let rows = (this.tables()[this.table] ?? []).filter((row) => this.predicates.every((predicate) => predicate(row)))
    if (this.groupColumn) {
      const counts = new Map<unknown, number>()
      for (const row of rows) {
        const key = row[this.groupColumn]
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
      return Array.from(counts.entries()).map(([interactionType, count]) => ({
        interaction_type: interactionType,
        count,
      }))
    }
    if (this.limitCount != null) rows = rows.slice(0, this.limitCount)
    return rows
  }
}

function sqlInteraction(row: Row): Row {
  return {
    id: row.id,
    entity_id: row.entity,
    deal_id: row.dealId ?? null,
    title: row.title ?? null,
    body: row.body ?? null,
    interaction_type: row.interactionType,
    status: row.status ?? 'done',
    scheduled_at: row.scheduledAt ?? null,
    occurred_at: row.occurredAt ?? null,
    duration_minutes: row.durationMinutes ?? null,
    author_user_id: row.authorUserId ?? null,
    owner_user_id: row.ownerUserId ?? null,
    visibility: row.visibility ?? null,
    organization_id: row.organizationId,
    tenant_id: row.tenantId,
    deleted_at: row.deletedAt ?? null,
    created_at: row.createdAt,
    updated_at: row.updatedAt ?? row.createdAt,
    priority: row.priority ?? null,
    appearance_icon: null,
    appearance_color: null,
    source: row.source ?? null,
    location: null,
    all_day: null,
    recurrence_rule: null,
    recurrence_end: null,
    participants: null,
    reminder_minutes: null,
    linked_entities: null,
    guest_permissions: null,
    pinned: false,
  }
}

function createEntityManager() {
  const em = {
    fork() {
      return em
    },
    getKysely() {
      return {
        selectFrom: (table: string) => new MemoryQuery(table, () => ({
          customer_interactions: harness.interactions.map(sqlInteraction),
        })),
      }
    },
    async find(entity: unknown, where: unknown, options?: { offset?: number; limit?: number }) {
      if (isEntity(entity, Organization)) {
        const requested = (where as { id?: { $in?: string[] } })?.id?.$in ?? []
        if (!requested.includes(ORG_A)) return []
        return [{ id: ORG_A, descendantIds: [], deletedAt: null }]
      }
      if (isEntity(entity, UserRole)) {
        return [{ role: { id: ROLE_ID } }]
      }
      if (isEntity(entity, RoleAcl)) {
        return [{
          isSuperAdmin: false,
          featuresJson: VIEW_FEATURES,
          organizationsJson: harness.organizations,
        }]
      }
      if (isEntity(entity, CustomerActivity)) return selectRows(harness.activities, where, options)
      if (isEntity(entity, CustomerInteraction)) return selectRows(harness.interactions, where, options)
      if (isEntity(entity, CustomerTodoLink)) return selectRows(harness.todoLinks, where, options)
      return []
    },
    async findAndCount(entity: unknown, where: unknown, options?: { offset?: number; limit?: number }) {
      const rows = await em.find(entity, where, options)
      const total = (await em.find(entity, where)).length
      return [rows, total]
    },
    async count(entity: unknown, where: unknown) {
      return (await em.find(entity, where)).length
    },
    async findOne(entity: unknown, where: Record<string, unknown>) {
      if (isEntity(entity, User)) {
        return {
          id: USER_ID,
          tenantId: TENANT_ID,
          organizationId: harness.auth.orgId,
        }
      }
      if (isEntity(entity, RoleAcl) && where.isSuperAdmin === true) return null
      return null
    },
  }
  return em
}

function seedHistory(): void {
  const now = new Date('2026-06-15T10:15:00.000Z')
  harness.activities = [
    {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      activityType: 'note',
      subject: FOREIGN_ACTIVITY_SUBJECT,
      body: FOREIGN_ACTIVITY_BODY,
      occurredAt: now,
      createdAt: now,
      appearanceIcon: null,
      appearanceColor: null,
      entity: ENTITY_ID,
      authorUserId: null,
      deal: null,
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    },
    {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      activityType: 'note',
      subject: 'home-org-activity-subject',
      body: HOME_ACTIVITY_BODY,
      occurredAt: now,
      createdAt: now,
      appearanceIcon: null,
      appearanceColor: null,
      entity: ENTITY_ID,
      authorUserId: null,
      deal: null,
      tenantId: TENANT_ID,
      organizationId: ORG_A,
    },
    {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
      activityType: 'note',
      subject: 'other-tenant-activity-subject',
      body: OTHER_TENANT_BODY,
      occurredAt: now,
      createdAt: now,
      appearanceIcon: null,
      appearanceColor: null,
      entity: ENTITY_ID,
      authorUserId: null,
      deal: null,
      tenantId: OTHER_TENANT_ID,
      organizationId: ORG_B,
    },
  ]
  harness.interactions = [
    {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      interactionType: 'note',
      title: FOREIGN_CANONICAL_TITLE,
      body: FOREIGN_CANONICAL_BODY,
      source: CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE,
      status: 'done',
      occurredAt: now,
      scheduledAt: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      entity: ENTITY_ID,
      authorUserId: null,
      dealId: null,
      visibility: null,
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    },
    {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
      interactionType: 'note',
      title: FOREIGN_NOTE_TITLE,
      body: FOREIGN_NOTE_BODY,
      source: 'customers:note',
      status: 'done',
      occurredAt: now,
      scheduledAt: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      entity: ENTITY_ID,
      authorUserId: null,
      dealId: null,
      visibility: null,
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    },
    {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
      interactionType: 'task',
      title: FOREIGN_TASK_TITLE,
      body: FOREIGN_TASK_BODY,
      source: CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE,
      status: 'planned',
      occurredAt: null,
      scheduledAt: now,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      entity: ENTITY_ID,
      authorUserId: null,
      dealId: null,
      visibility: null,
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    },
    {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4',
      interactionType: 'email',
      title: 'private-email-subject',
      body: PRIVATE_EMAIL_BODY,
      source: 'customers:email',
      status: 'done',
      occurredAt: now,
      scheduledAt: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      entity: ENTITY_ID,
      authorUserId: OTHER_USER_ID,
      dealId: null,
      visibility: 'private',
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    },
    {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb5',
      interactionType: 'meeting',
      title: FOREIGN_MEETING_TITLE,
      body: 'foreign-org-meeting-body',
      source: 'customers:meeting',
      status: 'planned',
      occurredAt: null,
      scheduledAt: now,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      entity: ENTITY_ID,
      authorUserId: null,
      dealId: null,
      visibility: null,
      durationMinutes: 30,
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    },
  ]
  harness.todoLinks = [
    {
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
      todoId: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      todoSource: 'example:todo',
      entity: ENTITY_ID,
      createdAt: now,
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    },
  ]
  harness.todoRecords = [
    {
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      title: FOREIGN_TODO_TITLE,
      description: FOREIGN_TODO_DESCRIPTION,
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    },
  ]
}

function installContainer(): void {
  const em = createEntityManager()
  harness.rbac = new RbacService(em as never)
  const queryEngine = {
    async query(_source: string, options: {
      tenantId?: string
      organizationId?: string
      organizationIds?: Array<string | null>
      filters?: { id?: { $in?: string[] } }
    }) {
      const requestedIds = options.filters?.id?.$in
      const items = harness.todoRecords.filter((record) => {
        if (options.tenantId && record.tenantId !== options.tenantId) return false
        if (requestedIds && !requestedIds.includes(String(record.id))) return false
        if (options.organizationIds !== undefined) {
          const ids = (options.organizationIds ?? []).filter(
            (id): id is string => typeof id === 'string' && id.length > 0,
          )
          if (ids.length === 0) return false
          return ids.includes(String(record.organizationId))
        }
        if (typeof options.organizationId === 'string' && options.organizationId.length > 0) {
          return record.organizationId === options.organizationId
        }
        return true
      })
      return { items }
    },
  }
  harness.container = {
    resolve(name: string) {
      if (name === 'em') return em
      if (name === 'rbacService') return harness.rbac
      if (name === 'queryEngine') return queryEngine
      if (name === 'featureTogglesService') {
        return {
          async getBoolConfig(identifier: string) {
            if (identifier === 'customers.interactions.unified' || identifier === 'customers_interactions_unified') {
              return { ok: true, value: harness.unified }
            }
            return { ok: false }
          },
        }
      }
      throw new Error(`Unknown dependency: ${name}`)
    },
  }
}

async function invoke(
  requiredFeatures: string[],
  handler: (request: Request) => Promise<Response>,
  url: string,
): Promise<Response> {
  const request = new Request(url)
  attachTrustedAuthContext(request, { auth: harness.auth, status: 'authenticated' })
  const featureContext = await resolveFeatureCheckContext({
    container: harness.container as never,
    auth: harness.auth,
    request,
  })
  const allowed = await harness.rbac.userHasAllFeatures(harness.auth.sub, requiredFeatures, {
    tenantId: featureContext.scope.tenantId ?? harness.auth.tenantId,
    organizationId: featureContext.organizationId,
  })
  if (!allowed) {
    return new Response(JSON.stringify({ error: 'Forbidden' }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    })
  }
  return handler(request)
}

function expectHistoryHidden(body: string, secrets: string[]): void {
  for (const secret of secrets) {
    expect(body).not.toContain(secret)
  }
}

describe('empty organization scope does not expose another organization history', () => {
  beforeEach(() => {
    harness.organizations = []
    harness.unified = false
    harness.auth = {
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
      isSuperAdmin: false,
    }
    seedHistory()
    installContainer()
  })

  it('does not return another organization activity subjects or bodies from the activity list', async () => {
    const response = await invoke(
      ['customers.activities.view'],
      getActivities,
      'http://localhost/api/customers/activities',
    )
    const body = await response.text()

    expectHistoryHidden(body, [
      FOREIGN_ACTIVITY_SUBJECT,
      FOREIGN_ACTIVITY_BODY,
      FOREIGN_CANONICAL_TITLE,
      FOREIGN_CANONICAL_BODY,
      HOME_ACTIVITY_BODY,
      PRIVATE_EMAIL_BODY,
      OTHER_TENANT_BODY,
    ])
  })

  it('does not return another organization notes when the unified interaction read is enabled', async () => {
    harness.unified = true
    const response = await invoke(
      ['customers.activities.view'],
      getActivities,
      'http://localhost/api/customers/activities',
    )
    const body = await response.text()

    expectHistoryHidden(body, [
      FOREIGN_NOTE_TITLE,
      FOREIGN_NOTE_BODY,
      FOREIGN_CANONICAL_TITLE,
      FOREIGN_CANONICAL_BODY,
      PRIVATE_EMAIL_BODY,
      OTHER_TENANT_BODY,
    ])
  })

  it('does not return another organization interaction titles or bodies from the interaction list', async () => {
    const response = await invoke(
      ['customers.interactions.view'],
      getInteractions,
      'http://localhost/api/customers/interactions',
    )
    const body = await response.text()

    expectHistoryHidden(body, [
      FOREIGN_NOTE_TITLE,
      FOREIGN_NOTE_BODY,
      FOREIGN_CANONICAL_TITLE,
      FOREIGN_CANONICAL_BODY,
      FOREIGN_MEETING_TITLE,
      PRIVATE_EMAIL_BODY,
    ])
  })

  it('does not count another organization interactions', async () => {
    const response = await invoke(
      ['customers.interactions.view'],
      getInteractionCounts,
      `http://localhost/api/customers/interactions/counts?entityId=${ENTITY_ID}`,
    )
    const body = await response.text()
    expect(response.status).toBeLessThan(500)
    if (response.status === 200) {
      const payload = JSON.parse(body) as { result?: { total?: number } }
      expect(payload.result?.total ?? 0).toBe(0)
    }
  })

  it('does not return another organization meeting titles from conflict detection', async () => {
    const response = await invoke(
      ['customers.interactions.view'],
      getInteractionConflicts,
      'http://localhost/api/customers/interactions/conflicts?date=2026-06-15&startTime=10:00&duration=60&timezoneOffsetMinutes=0',
    )
    const body = await response.text()

    expectHistoryHidden(body, [FOREIGN_MEETING_TITLE, 'foreign-org-meeting-body'])
  })

  it('does not return another organization task or legacy todo text', async () => {
    const todos = await invoke(
      ['customers.view'],
      getTodos,
      'http://localhost/api/customers/todos',
    )
    const tasks = await invoke(
      ['customers.interactions.view'],
      getTasks,
      'http://localhost/api/customers/interactions/tasks',
    )
    const todoBody = await todos.text()
    const taskBody = await tasks.text()

    expectHistoryHidden(todoBody, [FOREIGN_TASK_TITLE, FOREIGN_TASK_BODY, FOREIGN_TODO_TITLE, FOREIGN_TODO_DESCRIPTION])
    expectHistoryHidden(taskBody, [FOREIGN_TASK_TITLE, FOREIGN_TASK_BODY, FOREIGN_TODO_TITLE, FOREIGN_TODO_DESCRIPTION])
  })

  it('still returns the caller organization activity when that organization is in scope', async () => {
    harness.organizations = [ORG_A]
    harness.auth = {
      ...harness.auth,
      orgId: ORG_A,
    }
    installContainer()

    const response = await invoke(
      ['customers.activities.view'],
      getActivities,
      'http://localhost/api/customers/activities',
    )
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(body).toContain(HOME_ACTIVITY_BODY)
    expectHistoryHidden(body, [FOREIGN_ACTIVITY_BODY, FOREIGN_CANONICAL_BODY, OTHER_TENANT_BODY, PRIVATE_EMAIL_BODY])
  })
})
