import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CustomerActivity, CustomerInteraction, CustomerTodoLink } from '@open-mercato/core/modules/customers/data/entities'
import { GET as getConflicts, metadata as conflictMetadata } from '../route'
import { GET as getCounts, metadata as countsMetadata } from '../../counts/route'
import { GET as getInteractions, metadata as interactionMetadata } from '../../route'
import { GET as getActivities, metadata as activityMetadata } from '../../../activities/route'
import { GET as getTasks, metadata as taskMetadata } from '../../tasks/route'
import { GET as getTodos, metadata as todoMetadata } from '../../../todos/route'

process.env.TENANT_DATA_ENCRYPTION = 'false'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const CALLER_ID = '22222222-2222-4222-8222-222222222222'
const STAFF_ID = '33333333-3333-4333-8333-333333333333'
const FOREIGN_ORG_ID = '44444444-4444-4444-8444-444444444444'
const ALLOWED_ORG_ID = '55555555-5555-4555-8555-555555555555'
const FOREIGN_MEETING_ID = '66666666-6666-4666-8666-666666666666'
const FOREIGN_TASK_ID = '88888888-8888-4888-8888-888888888888'
const ENTITY_ID = '77777777-7777-4777-8777-777777777777'
const FOREIGN_MEETING_TITLE = 'Northwind renewal meeting'
const FOREIGN_TASK_TITLE = 'Northwind onboarding task'

const FOREIGN_MARKERS = [FOREIGN_MEETING_ID, FOREIGN_TASK_ID, FOREIGN_MEETING_TITLE, FOREIGN_TASK_TITLE, FOREIGN_ORG_ID]

type StoredInteraction = {
  id: string
  organizationId: string
  tenantId: string
  interactionType: string
  title: string
  body: string
  status: string
  scheduledAt: Date
  occurredAt: Date | null
  durationMinutes: number
  createdAt: Date
  updatedAt: Date
  deletedAt: null
  authorUserId: string
  ownerUserId: string
  entity: string
  entityId: string
  dealId: null
  pinned: boolean
}

const scheduledAt = new Date('2026-06-15T10:00:00.000Z')
const createdAt = new Date('2026-06-01T00:00:00.000Z')

const foreignMeeting: StoredInteraction = {
  id: FOREIGN_MEETING_ID,
  organizationId: FOREIGN_ORG_ID,
  tenantId: TENANT_ID,
  interactionType: 'meeting',
  title: FOREIGN_MEETING_TITLE,
  body: 'Discuss the renewal with the customer.',
  status: 'planned',
  scheduledAt,
  occurredAt: null,
  durationMinutes: 60,
  createdAt,
  updatedAt: createdAt,
  deletedAt: null,
  authorUserId: STAFF_ID,
  ownerUserId: STAFF_ID,
  entity: ENTITY_ID,
  entityId: ENTITY_ID,
  dealId: null,
  pinned: false,
}

const foreignTask: StoredInteraction = {
  ...foreignMeeting,
  id: FOREIGN_TASK_ID,
  interactionType: 'task',
  title: FOREIGN_TASK_TITLE,
  body: 'Send the onboarding checklist.',
  scheduledAt: new Date('2026-06-15T11:00:00.000Z'),
}

const storedInteractions = [foreignMeeting, foreignTask]

const scopeState: {
  organizations: string[] | null
  homeOrgId: string | null
} = {
  organizations: [],
  homeOrgId: null,
}

function entityName(entity: unknown): string {
  if (typeof entity === 'function') return entity.name
  if (entity && typeof entity === 'object' && 'name' in entity && typeof entity.name === 'string') return entity.name
  return ''
}

function parameterValues(parameters: readonly unknown[]): unknown[] {
  const values: unknown[] = []
  for (const parameter of parameters) {
    if (Array.isArray(parameter)) values.push(...parameter)
    else values.push(parameter)
  }
  return values
}

function whereClause(sql: string): string {
  const index = sql.toLowerCase().lastIndexOf(' where ')
  return index === -1 ? '' : sql.slice(index)
}

function sqlAllowsOrganization(sql: string, parameters: readonly unknown[], organizationId: string): boolean {
  const clause = whereClause(sql)
  if (!/organization_id/i.test(clause)) return true
  return parameterValues(parameters).includes(organizationId)
}

function comparisonMatches(expected: unknown, actual: unknown): boolean {
  if (expected === undefined) return true
  if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date)) {
    const record = expected as Record<string, unknown>
    if ('$in' in record && Array.isArray(record.$in)) return record.$in.includes(actual)
    if ('$ne' in record) return actual !== record.$ne
    if ('$nin' in record && Array.isArray(record.$nin)) return !record.$nin.includes(actual)
  }
  return expected === actual
}

function whereAllowsInteraction(where: unknown, interaction: StoredInteraction): boolean {
  if (!where || typeof where !== 'object') return true
  if (Array.isArray(where)) return where.every((entry) => whereAllowsInteraction(entry, interaction))
  const record = where as Record<string, unknown>
  if (Array.isArray(record.$and)) return record.$and.every((entry) => whereAllowsInteraction(entry, interaction))
  if (Array.isArray(record.$or)) return record.$or.some((entry) => whereAllowsInteraction(entry, interaction))
  if ('organizationId' in record && !comparisonMatches(record.organizationId, interaction.organizationId)) return false
  if ('tenantId' in record && !comparisonMatches(record.tenantId, interaction.tenantId)) return false
  if ('interactionType' in record && !comparisonMatches(record.interactionType, interaction.interactionType)) return false
  if ('id' in record && !comparisonMatches(record.id, interaction.id)) return false
  if ('deletedAt' in record && record.deletedAt === null && interaction.deletedAt !== null) return false
  if ('status' in record && !comparisonMatches(record.status, interaction.status)) return false
  return true
}

function visibleInteractions(where: unknown): StoredInteraction[] {
  return storedInteractions.filter((interaction) => whereAllowsInteraction(where, interaction))
}

function toSqlRow(interaction: StoredInteraction): Record<string, unknown> {
  return {
    id: interaction.id,
    entity_id: interaction.entityId,
    deal_id: interaction.dealId,
    interaction_type: interaction.interactionType,
    title: interaction.title,
    body: interaction.body,
    status: interaction.status,
    scheduled_at: interaction.scheduledAt,
    occurred_at: interaction.occurredAt,
    priority: null,
    author_user_id: interaction.authorUserId,
    owner_user_id: interaction.ownerUserId,
    appearance_icon: null,
    appearance_color: null,
    source: null,
    duration_minutes: interaction.durationMinutes,
    location: null,
    all_day: false,
    recurrence_rule: null,
    recurrence_end: null,
    participants: null,
    reminder_minutes: null,
    visibility: null,
    linked_entities: null,
    guest_permissions: null,
    pinned: interaction.pinned,
    organization_id: interaction.organizationId,
    tenant_id: interaction.tenantId,
    created_at: interaction.createdAt,
    updated_at: interaction.updatedAt,
    __sort_value: interaction.scheduledAt,
  }
}

function rowsForSql(compiled: CompiledQuery): unknown[] {
  if (!/customer_interactions/i.test(compiled.sql)) return []
  if (!parameterValues(compiled.parameters).includes(TENANT_ID)) return []
  if (!sqlAllowsOrganization(compiled.sql, compiled.parameters, FOREIGN_ORG_ID)) return []
  if (/count\s*\(/i.test(compiled.sql)) {
    const counts = new Map<string, number>()
    for (const interaction of storedInteractions) counts.set(interaction.interactionType, (counts.get(interaction.interactionType) ?? 0) + 1)
    return Array.from(counts.entries()).map(([interactionType, count]) => ({ interaction_type: interactionType, count: String(count) }))
  }
  const clause = whereClause(compiled.sql)
  const limitedToStaff = /author_user_id"\s*=/.test(clause) && /owner_user_id"\s*=/.test(clause)
  if (limitedToStaff && !parameterValues(compiled.parameters).includes(STAFF_ID)) return []
  if (/entity_id/i.test(clause) && !parameterValues(compiled.parameters).includes(ENTITY_ID)) return []
  return storedInteractions.map(toSqlRow)
}

function createRecordingKysely(): Kysely<any> {
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (instance: Kysely<any>) => new PostgresIntrospector(instance),
    },
  })
  ;(db.getExecutor() as { executeQuery: (query: CompiledQuery) => Promise<{ rows: unknown[] }> }).executeQuery = async (compiledQuery) => ({
    rows: rowsForSql(compiledQuery),
  })
  return db
}

const em = {
  fork() {
    return em
  },
  getKysely() {
    return createRecordingKysely()
  },
  getMetadata() {
    return { find: () => null }
  },
  async findOne(entity: unknown, where: Record<string, unknown>) {
    const name = entityName(entity)
    if (name === UserAcl.name || entity === UserAcl) {
      if (where.isSuperAdmin === true) return null
      if (where.tenantId !== TENANT_ID) return null
      return {
        isSuperAdmin: false,
        featuresJson: [
          'customers.interactions.view',
          'customers.activities.view',
          'customers.view',
        ],
        organizationsJson: scopeState.organizations,
      }
    }
    if (name === User.name || entity === User) {
      if (where.id !== CALLER_ID) return null
      return { id: CALLER_ID, tenantId: TENANT_ID, organizationId: scopeState.homeOrgId }
    }
    return null
  },
  async find(entity: unknown, where: unknown) {
    const name = entityName(entity)
    if (name === Organization.name || entity === Organization) {
      const requested = (where as { id?: { $in?: string[] } })?.id?.$in ?? []
      return requested
        .filter((id) => id === ALLOWED_ORG_ID || id === FOREIGN_ORG_ID)
        .map((id) => ({ id, descendantIds: [] }))
    }
    if (name === CustomerInteraction.name || entity === CustomerInteraction) {
      return visibleInteractions(where).map((interaction) => ({ ...interaction }))
    }
    if (name === UserRole.name || entity === UserRole) return []
    if (name === CustomerActivity.name || entity === CustomerActivity) return []
    if (name === CustomerTodoLink.name || entity === CustomerTodoLink) return []
    return []
  },
  async findAndCount(entity: unknown, where: unknown) {
    const rows = await em.find(entity, where)
    return [rows, rows.length]
  },
  async count(entity: unknown, where: unknown) {
    const rows = await em.find(entity, where)
    return rows.length
  },
}

const rbac = new RbacService(em as never)

function callerAuth() {
  return {
    sub: CALLER_ID,
    userId: CALLER_ID,
    tenantId: TENANT_ID,
    orgId: scopeState.homeOrgId,
    isSuperAdmin: false,
  }
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (token: string) => {
      if (token === 'em') return em
      if (token === 'rbacService') return rbac
      if (token === 'queryEngine') return { query: async () => ({ items: [], total: 0 }) }
      if (token === 'featureTogglesService') return null
      throw new Error(`[internal] test container has no ${token}`)
    },
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => callerAuth(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'

async function dispatch(
  handler: (request: Request) => Promise<Response>,
  request: Request,
  features: string[],
): Promise<Response> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(request)
  if (!auth?.sub || !auth.tenantId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const featureContext = await resolveFeatureCheckContext({ container, auth, request })
  const allowed = await rbac.userHasAllFeatures(auth.sub, features, {
    tenantId: featureContext.scope.tenantId ?? auth.tenantId ?? null,
    organizationId: featureContext.organizationId,
  })
  if (!allowed) {
    return Response.json({ error: 'Forbidden' }, { status: 403 })
  }
  return handler(request)
}

async function responseText(response: Response): Promise<string> {
  return await response.text()
}

function expectNoForeignData(status: number, body: string): void {
  if (status === 200) {
    for (const marker of FOREIGN_MARKERS) expect(body).not.toContain(marker)
    return
  }
  expect(status).toBeGreaterThanOrEqual(400)
  expect(status).toBeLessThan(500)
  for (const marker of FOREIGN_MARKERS) expect(body).not.toContain(marker)
}

const conflictUrl = `https://example.test/api/customers/interactions/conflicts?date=2026-06-15&startTime=09:00&duration=180&timezoneOffsetMinutes=0&userId=${STAFF_ID}`
const countsUrl = `https://example.test/api/customers/interactions/counts?entityId=${ENTITY_ID}`
const listUrl = 'https://example.test/api/customers/interactions?limit=10'
const activitiesUrl = 'https://example.test/api/customers/activities?page=1&pageSize=10'
const tasksUrl = 'https://example.test/api/customers/interactions/tasks?page=1&pageSize=10'
const todosUrl = 'https://example.test/api/customers/todos?page=1&pageSize=10'

beforeEach(() => {
  scopeState.organizations = []
  scopeState.homeOrgId = null
})

describe('empty organization scope must not disclose another organization', () => {
  test('conflict lookup does not return another organization meeting title, time, or type', async () => {
    const response = await dispatch(getConflicts, new Request(conflictUrl), conflictMetadata.GET.requireFeatures)
    expectNoForeignData(response.status, await responseText(response))
  })

  test('interaction counts do not include another organization activity', async () => {
    const response = await dispatch(getCounts, new Request(countsUrl), countsMetadata.GET.requireFeatures)
    const body = await responseText(response)
    expectNoForeignData(response.status, body)
    if (response.status === 200) {
      const parsed = JSON.parse(body) as { result?: { total?: number; meeting?: number; task?: number } }
      expect(parsed.result?.total ?? 0).toBe(0)
      expect(parsed.result?.meeting ?? 0).toBe(0)
      expect(parsed.result?.task ?? 0).toBe(0)
    }
  })

  test('interaction list does not return another organization title or body', async () => {
    const response = await dispatch(getInteractions, new Request(listUrl), interactionMetadata.GET.requireFeatures)
    expectNoForeignData(response.status, await responseText(response))
  })

  test('activity list does not return another organization subject or body', async () => {
    const response = await dispatch(getActivities, new Request(activitiesUrl), activityMetadata.GET.requireFeatures)
    expectNoForeignData(response.status, await responseText(response))
  })

  test('task list does not return another organization task title', async () => {
    const response = await dispatch(getTasks, new Request(tasksUrl), taskMetadata.GET.requireFeatures)
    expectNoForeignData(response.status, await responseText(response))
  })

  test('todo list does not return another organization task title', async () => {
    const response = await dispatch(getTodos, new Request(todosUrl), todoMetadata.GET.requireFeatures)
    expectNoForeignData(response.status, await responseText(response))
  })

  test('a caller limited to one organization still cannot read another organization meeting', async () => {
    scopeState.organizations = [ALLOWED_ORG_ID]
    const response = await dispatch(getConflicts, new Request(conflictUrl), conflictMetadata.GET.requireFeatures)
    expectNoForeignData(response.status, await responseText(response))
  })
})
