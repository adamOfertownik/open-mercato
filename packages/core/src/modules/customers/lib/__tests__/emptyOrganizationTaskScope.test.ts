/** @jest-environment node */

import { CustomerInteraction, CustomerTodoLink } from '../../data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { User, UserAcl } from '@open-mercato/core/modules/auth/data/entities'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { EXAMPLE_TODO_SOURCE } from '../interactionCompatibility'
import { GET as getTasks } from '../../api/interactions/tasks/route'
import { GET as getTodos } from '../../api/todos/route'
import { GET as getActivities } from '../../api/activities/route'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const OTHER_TENANT = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const DELETED_HOME = '66666666-6666-4666-8666-666666666666'
const PERSON = '77777777-7777-4777-8777-777777777777'

const FOREIGN_TASK_TITLE = 'Foreign organization renewal task'
const FOREIGN_TASK_BODY = 'Foreign organization private task notes'
const FOREIGN_TASK_DUE = '2026-12-01T15:00:00.000Z'
const FOREIGN_LEGACY_TITLE = 'Foreign organization legacy todo'
const FOREIGN_LEGACY_BODY = 'Foreign organization legacy todo notes'
const FOREIGN_ACTIVITY_SUBJECT = 'Foreign organization call notes'
const FOREIGN_ACTIVITY_BODY = 'Foreign organization private call transcript'
const OTHER_TENANT_TITLE = 'Other tenant task that must stay hidden'
const OWN_TASK_TITLE = 'Allowed organization task'

type AuthShape = {
  sub: string
  tenantId: string
  orgId: string | null
  isSuperAdmin: boolean
}

type TodoDocument = {
  id: string
  title: string
  description: string
  is_done: boolean
  due_at: string
  organization_id: string
  tenant_id: string
}

type Store = {
  interactions: Array<Record<string, unknown>>
  links: Array<Record<string, unknown>>
  organizations: Array<Record<string, unknown>>
  user: Record<string, unknown>
  userAcl: Record<string, unknown>
  todos: TodoDocument[]
}

const flags = {
  unified: false,
  legacyAdapters: true,
}

function matchesWhere(record: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === '$or') {
      return (condition as Array<Record<string, unknown>>).some((clause) => matchesWhere(record, clause))
    }
    if (key === '$and') {
      return (condition as Array<Record<string, unknown>>).every((clause) => matchesWhere(record, clause))
    }
    const value = record[key]
    if (condition !== null && typeof condition === 'object' && !(condition instanceof Date)) {
      const operators = condition as Record<string, unknown>
      if ('$in' in operators) return (operators.$in as unknown[]).includes(value)
      if ('$ne' in operators) return value !== operators.$ne
      if ('$ilike' in operators) {
        const needle = String(operators.$ilike).replace(/%/g, '').toLowerCase()
        return typeof value === 'string' && value.toLowerCase().includes(needle)
      }
      return false
    }
    return value === condition
  })
}

function createEntityManager(store: Store) {
  const rowsFor = (entity: unknown): Array<Record<string, unknown>> => {
    if (entity === CustomerInteraction) return store.interactions
    if (entity === CustomerTodoLink) return store.links
    if (entity === Organization) return store.organizations
    if (entity === User) return [store.user]
    if (entity === UserAcl) return [store.userAcl]
    return []
  }

  const select = (entity: unknown, where: Record<string, unknown> | undefined) => {
    const rows = rowsFor(entity)
    if (!where) return rows
    return rows.filter((row) => matchesWhere(row, where))
  }

  const em = {
    find: jest.fn(async (entity: unknown, where?: Record<string, unknown>, options?: Record<string, unknown>) => {
      const matched = select(entity, where)
      const offset = typeof options?.offset === 'number' ? options.offset : 0
      const limit = typeof options?.limit === 'number' ? options.limit : undefined
      const page = matched.slice(offset)
      return limit === undefined ? page : page.slice(0, limit)
    }),
    findOne: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
      return select(entity, where)[0] ?? null
    }),
    findAndCount: jest.fn(async (entity: unknown, where?: Record<string, unknown>, options?: Record<string, unknown>) => {
      const matched = select(entity, where)
      const offset = typeof options?.offset === 'number' ? options.offset : 0
      const limit = typeof options?.limit === 'number' ? options.limit : undefined
      const page = limit === undefined ? matched.slice(offset) : matched.slice(offset, offset + limit)
      return [page, matched.length]
    }),
    count: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => select(entity, where).length),
    fork() {
      return em
    },
    getMetadata() {
      return { find: () => null }
    },
  }
  return em
}

// Mirrors QueryEngine.resolveOrganizationScope + applyOrganizationScope:
// an omitted organizationIds argument does not constrain the query, and an
// explicit empty id list matches nothing (`1 = 0`).
function queryEngineScope(options: { organizationIds?: string[] | null; organizationId?: string | null }) {
  if (options.organizationIds !== undefined) {
    const raw = (options.organizationIds ?? []).map((id) => (typeof id === 'string' ? id.trim() : id))
    const includeNull = raw.some((id) => id == null || id === '')
    const ids = raw.filter((id): id is string => typeof id === 'string' && id.length > 0)
    return { ids: Array.from(new Set(ids)), includeNull }
  }
  if (typeof options.organizationId === 'string' && options.organizationId.trim().length > 0) {
    return { ids: [options.organizationId], includeNull: false }
  }
  return null
}

function createQueryEngine(store: Store) {
  return {
    query: jest.fn(async (_entity: string, options: { organizationIds?: string[]; organizationId?: string; filters?: { id?: { $in?: string[] } } }) => {
      const scope = queryEngineScope(options)
      const ids = options.filters?.id?.$in
      const items = store.todos.filter((todo) => {
        if (ids && !ids.includes(todo.id)) return false
        if (!scope) return true
        if (scope.ids.length === 0 && !scope.includeNull) return false
        return scope.ids.includes(todo.organization_id)
      })
      return { items }
    }),
  }
}

function createStore(organizationsJson: string[] | null): Store {
  const createdAt = new Date('2026-08-01T10:00:00.000Z')
  const updatedAt = new Date('2026-08-02T10:00:00.000Z')
  const dueAt = new Date(FOREIGN_TASK_DUE)
  const interaction = (
    id: string,
    organizationId: string,
    tenantId: string,
    interactionType: string,
    title: string,
    body: string,
  ) => ({
    id,
    organizationId,
    tenantId,
    interactionType,
    title,
    body,
    status: 'done',
    source: null,
    entity: PERSON,
    createdAt,
    updatedAt,
    deletedAt: null,
    scheduledAt: dueAt,
    occurredAt: null,
    priority: 2,
    authorUserId: null,
    dealId: null,
  })

  return {
    interactions: [
      interaction('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', ORG_A, TENANT, 'task', OWN_TASK_TITLE, 'Allowed organization notes'),
      interaction('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', ORG_B, TENANT, 'task', FOREIGN_TASK_TITLE, FOREIGN_TASK_BODY),
      interaction('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', ORG_B, OTHER_TENANT, 'task', OTHER_TENANT_TITLE, 'Other tenant notes'),
      interaction('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4', ORG_B, TENANT, 'note', FOREIGN_ACTIVITY_SUBJECT, FOREIGN_ACTIVITY_BODY),
    ],
    links: [
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        todoId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        todoSource: EXAMPLE_TODO_SOURCE,
        entity: PERSON,
        tenantId: TENANT,
        organizationId: ORG_B,
        createdAt,
        createdByUserId: null,
      },
    ],
    organizations: [
      { id: ORG_A, tenant: TENANT, deletedAt: null, descendantIds: [] },
      { id: ORG_B, tenant: TENANT, deletedAt: null, descendantIds: [] },
    ],
    user: { id: USER_ID, tenantId: TENANT, organizationId: null },
    userAcl: {
      user: USER_ID,
      tenantId: TENANT,
      isSuperAdmin: false,
      featuresJson: ['customers.view', 'customers.interactions.view', 'customers.activities.view'],
      organizationsJson,
    },
    todos: [
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        title: FOREIGN_LEGACY_TITLE,
        description: FOREIGN_LEGACY_BODY,
        is_done: true,
        due_at: FOREIGN_TASK_DUE,
        organization_id: ORG_B,
        tenant_id: TENANT,
      },
    ],
  }
}

function installRuntime(store: Store, auth: AuthShape) {
  const em = createEntityManager(store)
  const queryEngine = createQueryEngine(store)
  const rbac = new RbacService(em as never)
  const container = {
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'rbacService') return rbac
      if (name === 'queryEngine') return queryEngine
      if (name === 'featureTogglesService') {
        return {
          getBoolConfig: async (identifier: string) => {
            if (identifier.includes('unified')) return { ok: true, value: flags.unified }
            if (identifier.includes('legacy')) return { ok: true, value: flags.legacyAdapters }
            return { ok: false }
          },
        }
      }
      throw new Error(`[internal] Unexpected container resolve: ${name}`)
    },
  }
  const authModule = jest.requireMock('@open-mercato/shared/lib/auth/server') as {
    getAuthFromRequest: jest.Mock
  }
  const diModule = jest.requireMock('@open-mercato/shared/lib/di/container') as {
    createRequestContainer: jest.Mock
  }
  authModule.getAuthFromRequest.mockResolvedValue(auth)
  diModule.createRequestContainer.mockResolvedValue(container)
  return { em, rbac, container }
}

function requestFor(path: string): Request {
  return new Request(`http://localhost${path}`)
}

async function responseText(response: Response): Promise<{ status: number; body: string }> {
  return { status: response.status, body: await response.text() }
}

describe('empty organization scope on customer task reads', () => {
  beforeEach(() => {
    flags.unified = false
    flags.legacyAdapters = true
  })

  async function expectFeatureAllows(auth: AuthShape, feature: string) {
    const store = createStore([])
    const { rbac, container } = installRuntime(store, auth)
    const request = requestFor('/api/customers/interactions/tasks')
    const featureContext = await resolveFeatureCheckContext({ container: container as never, auth, request })
    const allowed = await rbac.userHasAllFeatures(auth.sub, [feature], {
      tenantId: featureContext.scope.tenantId ?? auth.tenantId,
      organizationId: featureContext.organizationId,
    })
    expect(featureContext.scope.filterIds).toEqual([])
    expect(allowed).toBe(true)
  }

  it('lets a signed-in user with an empty organization allow-list pass the task feature check', async () => {
    await expectFeatureAllows(
      { sub: USER_ID, tenantId: TENANT, orgId: null, isSuperAdmin: false },
      'customers.interactions.view',
    )
    await expectFeatureAllows(
      { sub: USER_ID, tenantId: TENANT, orgId: DELETED_HOME, isSuperAdmin: false },
      'customers.view',
    )
  })

  it.each([
    ['no home organization', null],
    ['a home organization that no longer resolves', DELETED_HOME],
  ])(
    'does not return another organization\'s tasks or legacy todos when the allow-list is empty and the caller has %s',
    async (_label, orgId) => {
      const auth: AuthShape = { sub: USER_ID, tenantId: TENANT, orgId, isSuperAdmin: false }
      installRuntime(createStore([]), auth)

      flags.unified = false
      const mergedTasks = await responseText(await getTasks(requestFor('/api/customers/interactions/tasks')))
      flags.unified = true
      const unifiedTasks = await responseText(await getTasks(requestFor('/api/customers/interactions/tasks')))
      flags.unified = false
      const mergedTodos = await responseText(await getTodos(requestFor('/api/customers/todos')))
      flags.unified = true
      const unifiedTodos = await responseText(await getTodos(requestFor('/api/customers/todos')))
      flags.unified = true
      const activities = await responseText(await getActivities(requestFor('/api/customers/activities')))

      for (const result of [mergedTasks, unifiedTasks, mergedTodos, unifiedTodos, activities]) {
        expect(result.status).toBeLessThan(500)
        expect(result.body).not.toContain(OTHER_TENANT_TITLE)
      }

      for (const result of [mergedTasks, unifiedTasks, mergedTodos, unifiedTodos]) {
        expect(result.body).not.toContain(FOREIGN_TASK_TITLE)
        expect(result.body).not.toContain(FOREIGN_TASK_BODY)
        expect(result.body).not.toContain(FOREIGN_TASK_DUE)
        expect(result.body).not.toContain(ORG_B)
      }

      for (const result of [mergedTasks, mergedTodos]) {
        expect(result.body).not.toContain(FOREIGN_LEGACY_TITLE)
        expect(result.body).not.toContain(FOREIGN_LEGACY_BODY)
      }

      expect(activities.body).not.toContain(FOREIGN_ACTIVITY_SUBJECT)
      expect(activities.body).not.toContain(FOREIGN_ACTIVITY_BODY)
      expect(activities.body).not.toContain(ORG_B)
    },
  )

  it('still returns another organization\'s tasks when the caller is unrestricted', async () => {
    const store = createStore(null)
    store.userAcl.isSuperAdmin = true
    store.userAcl.featuresJson = ['*']
    installRuntime(store, { sub: USER_ID, tenantId: TENANT, orgId: null, isSuperAdmin: true })
    flags.unified = true
    const tasks = await responseText(await getTasks(requestFor('/api/customers/interactions/tasks')))
    expect(tasks.status).toBe(200)
    expect(tasks.body).toContain(FOREIGN_TASK_TITLE)
    expect(tasks.body).toContain(OWN_TASK_TITLE)
    expect(tasks.body).not.toContain(OTHER_TENANT_TITLE)
  })

  it('returns only the granted organization when the allow-list names one organization', async () => {
    installRuntime(createStore([ORG_A]), { sub: USER_ID, tenantId: TENANT, orgId: null, isSuperAdmin: false })
    flags.unified = true
    const tasks = await responseText(await getTasks(requestFor('/api/customers/interactions/tasks')))
    expect(tasks.status).toBe(200)
    expect(tasks.body).toContain(OWN_TASK_TITLE)
    expect(tasks.body).not.toContain(FOREIGN_TASK_TITLE)
    expect(tasks.body).not.toContain(FOREIGN_TASK_BODY)
    expect(tasks.body).not.toContain(ORG_B)
  })
})
