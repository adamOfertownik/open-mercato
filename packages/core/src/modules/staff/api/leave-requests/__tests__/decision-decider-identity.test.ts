/** @jest-environment node */
/**
 * A leave manager must not be able to name another user as the person who
 * approved or rejected a leave request. The stored request and the action-log
 * snapshot record the authenticated caller.
 */
import type { AwilixContainer } from 'awilix'
import { CommandBus } from '@open-mercato/shared/lib/commands'

process.env.TENANT_DATA_ENCRYPTION = 'off'

const ACTOR_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_USER_ID = '99999999-9999-4999-8999-999999999999'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const REQUEST_ID = '44444444-4444-4444-8444-444444444444'
const MEMBER_ID = '55555555-5555-4555-8555-555555555555'
const SUBMITTER_ID = '66666666-6666-4666-8666-666666666666'

type LeaveRow = {
  id: string
  tenantId: string
  organizationId: string
  member: { id: string }
  startDate: Date
  endDate: Date
  timezone: string
  status: 'pending' | 'approved' | 'rejected'
  unavailabilityReasonEntryId: string | null
  unavailabilityReasonValue: string | null
  note: string | null
  decisionComment: string | null
  submittedByUserId: string | null
  decidedByUserId: string | null
  decidedAt: Date | null
  createdAt: Date
  updatedAt: Date
  deletedAt: Date | null
}

type StoredRow = LeaveRow | Record<string, unknown>

type ActionLogRecord = {
  commandId?: string
  snapshotBefore?: { decidedByUserId?: string | null } | null
  snapshotAfter?: { decidedByUserId?: string | null; status?: string } | null
}

const runtime: {
  container: AwilixContainer
  auth: { sub: string; tenantId: string; orgId: string; features: string[] }
  leave: LeaveRow
  logs: ActionLogRecord[]
} = {
  container: null as unknown as AwilixContainer,
  auth: {
    sub: ACTOR_ID,
    tenantId: TENANT_ID,
    orgId: ORG_ID,
    features: ['staff.leave_requests.manage'],
  },
  leave: null as unknown as LeaveRow,
  logs: [],
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => runtime.container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => runtime.auth),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    tenantId: TENANT_ID,
    selectedId: ORG_ID,
    filterIds: [ORG_ID],
    allowedIds: [ORG_ID],
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

function matchesWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  for (const [key, expected] of Object.entries(where)) {
    if (expected && typeof expected === 'object' && '$in' in (expected as Record<string, unknown>)) {
      const list = (expected as { $in: unknown[] }).$in
      if (!list.includes(row[key])) return false
      continue
    }
    if (row[key] !== expected) return false
  }
  return true
}

function createMemoryEm(seed: LeaveRow) {
  const rows: StoredRow[] = [seed]
  const em = {
    rows,
    fork() {
      return em
    },
    async findOne(_entity: unknown, where: Record<string, unknown>) {
      return rows.find((row) => matchesWhere(row as Record<string, unknown>, where)) ?? null
    },
    async find(_entity: unknown, where: Record<string, unknown>) {
      return rows.filter((row) => matchesWhere(row as Record<string, unknown>, where))
    },
    create(_entity: unknown, data: Record<string, unknown>) {
      return { ...data }
    },
    persist(entity: StoredRow) {
      const id = (entity as { id?: string }).id
      if (!id) return
      const index = rows.findIndex((row) => (row as { id?: string }).id === id)
      if (index === -1) rows.push(entity)
    },
    async flush() {},
    async transactional(work: (trx: typeof em) => Promise<unknown>) {
      return work(em)
    },
    getMetadata() {
      return { find: () => undefined }
    },
  }
  return em
}

function installRuntime() {
  const leave = pendingLeave()
  const logs: ActionLogRecord[] = []
  const em = createMemoryEm(leave)
  const commandBus = new CommandBus()
  const container = {
    hasRegistration(name: string) {
      return name === 'commandBus' || name === 'em' || name === 'dataEngine' || name === 'actionLogService'
    },
    resolve(name: string) {
      if (name === 'commandBus') return commandBus
      if (name === 'em') return em
      if (name === 'dataEngine') {
        return {
          markOrmEntityChange() {},
          async flushOrmEntityChanges() {},
        }
      }
      if (name === 'actionLogService') {
        return {
          async log(payload: ActionLogRecord) {
            logs.push(payload)
            return {
              id: 'log-1',
              undoToken: 'undo-token',
              commandId: payload.commandId ?? null,
              createdAt: new Date(),
              actionLabel: null,
              resourceKind: 'staff.leave_request',
              resourceId: leave.id,
            }
          },
        }
      }
      throw new Error(`unregistered dependency: ${name}`)
    },
  }
  runtime.leave = leave
  runtime.logs = logs
  runtime.container = container as unknown as AwilixContainer
  runtime.auth = {
    sub: ACTOR_ID,
    tenantId: TENANT_ID,
    orgId: ORG_ID,
    features: ['staff.leave_requests.manage'],
  }
  return { leave, logs, commandBus }
}

function pendingLeave(): LeaveRow {
  const now = new Date('2026-06-01T00:00:00.000Z')
  return {
    id: REQUEST_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    member: { id: MEMBER_ID },
    startDate: new Date('2026-06-10T00:00:00.000Z'),
    endDate: new Date('2026-06-10T00:00:00.000Z'),
    timezone: 'UTC',
    status: 'pending',
    unavailabilityReasonEntryId: null,
    unavailabilityReasonValue: null,
    note: null,
    decisionComment: null,
    submittedByUserId: SUBMITTER_ID,
    decidedByUserId: null,
    decidedAt: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  }
}

function decisionRequest(path: string, body: Record<string, unknown>) {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

type DecisionRoute = (req: Request) => Promise<Response>

async function loadRoutes(): Promise<{ accept: DecisionRoute; reject: DecisionRoute }> {
  await import('../../../commands/leave-requests')
  const accept = (await import('../accept/route')).POST
  const reject = (await import('../reject/route')).POST
  return { accept, reject }
}

function expectRecordedDecider(leave: LeaveRow, logs: ActionLogRecord[], status: 'approved' | 'rejected') {
  const decisionLog = logs.find((entry) => entry.snapshotAfter?.status === status)
  expect({
    status: leave.status,
    decidedByUserId: leave.decidedByUserId,
    snapshotDecidedByUserId: decisionLog?.snapshotAfter?.decidedByUserId ?? null,
  }).toEqual({
    status,
    decidedByUserId: ACTOR_ID,
    snapshotDecidedByUserId: ACTOR_ID,
  })
}

describe('leave decision identity', () => {
  let accept: DecisionRoute
  let reject: DecisionRoute

  beforeAll(async () => {
    const routes = await loadRoutes()
    accept = routes.accept
    reject = routes.reject
  })

  it('records the signed-in user when approve omits a decider', async () => {
    const { leave, logs } = installRuntime()
    const response = await accept(decisionRequest('/api/staff/leave-requests/accept', { id: REQUEST_ID }))
    expect(response.status).toBe(200)
    expectRecordedDecider(leave, logs, 'approved')
  })

  it('records the signed-in user when approve names another user as the decider', async () => {
    const { leave, logs } = installRuntime()
    const response = await accept(decisionRequest('/api/staff/leave-requests/accept', {
      id: REQUEST_ID,
      decidedByUserId: OTHER_USER_ID,
      decisionComment: 'approved in the meeting',
    }))
    expect(response.status).toBe(200)
    expectRecordedDecider(leave, logs, 'approved')
  })

  it('records the signed-in user when reject names another user as the decider', async () => {
    const { leave, logs } = installRuntime()
    const response = await reject(decisionRequest('/api/staff/leave-requests/reject', {
      id: REQUEST_ID,
      decidedByUserId: OTHER_USER_ID,
      decisionComment: 'not this week',
    }))
    expect(response.status).toBe(200)
    expectRecordedDecider(leave, logs, 'rejected')
  })

  it('records the signed-in user when an approve command input names another user', async () => {
    const { leave, logs, commandBus } = installRuntime()
    await commandBus.execute('staff.leave-requests.accept', {
      input: { id: REQUEST_ID, decidedByUserId: OTHER_USER_ID, decisionComment: 'from the inbox' },
      ctx: commandContext(),
    })
    expectRecordedDecider(leave, logs, 'approved')
  })

  it('records the signed-in user when a reject command input names another user', async () => {
    const { leave, logs, commandBus } = installRuntime()
    await commandBus.execute('staff.leave-requests.reject', {
      input: { id: REQUEST_ID, decidedByUserId: OTHER_USER_ID },
      ctx: commandContext(),
    })
    expectRecordedDecider(leave, logs, 'rejected')
  })
})

function commandContext() {
  return {
    container: runtime.container,
    auth: runtime.auth,
    organizationScope: {
      tenantId: TENANT_ID,
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
    },
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
  }
}
