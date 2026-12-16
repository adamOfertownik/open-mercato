import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { normalizeFilters, type NormalizedFilter } from '@open-mercato/shared/lib/query/join-utils'
import { PlannerAvailabilityRule } from '../../data/entities'
import { StaffLeaveRequest, StaffTeamMember } from '../../../staff/data/entities'
import { GET } from '../availability'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
  getAuthFromCookies: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

const TENANT_ID = '44444444-4444-4444-8444-444444444444'
const ORGANIZATION_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_ORGANIZATION_ID = '66666666-6666-4666-8666-666666666666'
const EMPLOYEE_USER_ID = '11111111-1111-4111-8111-111111111111'
const MANAGER_USER_ID = '88888888-8888-4888-8888-888888888888'
const COLLEAGUE_MEMBER_ID = '22222222-2222-4222-8222-222222222222'
const EMPLOYEE_MEMBER_ID = '33333333-3333-4333-8333-333333333333'
const COLLEAGUE_LEAVE_ID = '77777777-7777-4777-8777-777777777777'
const EMPLOYEE_LEAVE_ID = '77777777-7777-4777-8777-777777777778'
const REASON_ENTRY_ID = '99999999-9999-4999-8999-999999999999'

const COLLEAGUE_NOTE = 'Medical leave explanation stored on the approved request'
const COLLEAGUE_REASON = 'surgery-recovery-personal'
const EMPLOYEE_NOTE = 'Employee own appointment explanation'
const OTHER_ORGANIZATION_NOTE = 'Leave explanation belonging to another organization'

const EMPLOYEE_FEATURES = [
  'planner.view',
  'staff.leave_requests.send',
  'staff.my_availability.view',
  'staff.my_availability.manage',
  'staff.my_leave_requests.view',
  'staff.my_leave_requests.send',
  'staff.timesheets.view',
  'staff.timesheets.manage_own',
  'staff.timesheets.projects.view',
]

const MANAGER_FEATURES = [...EMPLOYEE_FEATURES, 'staff.leave_requests.manage']

const COLUMN_TO_PROPERTY: Record<string, string> = {
  id: 'id',
  tenant_id: 'tenantId',
  organization_id: 'organizationId',
  subject_type: 'subjectType',
  subject_id: 'subjectId',
  timezone: 'timezone',
  rrule: 'rrule',
  exdates: 'exdates',
  kind: 'kind',
  note: 'note',
  unavailability_reason_entry_id: 'unavailabilityReasonEntryId',
  unavailability_reason_value: 'unavailabilityReasonValue',
  created_at: 'createdAt',
  updated_at: 'updatedAt',
  deleted_at: 'deletedAt',
}

type StoredRecord = Record<string, unknown>

const availabilityRules: StoredRecord[] = []
const teamMembers: StoredRecord[] = [
  {
    id: EMPLOYEE_MEMBER_ID,
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    userId: EMPLOYEE_USER_ID,
    deletedAt: null,
  },
  {
    id: COLLEAGUE_MEMBER_ID,
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    userId: '22222222-2222-4222-8222-222222222223',
    deletedAt: null,
  },
]

const leaveRequests = new Map<string, StoredRecord>([
  [COLLEAGUE_LEAVE_ID, {
    id: COLLEAGUE_LEAVE_ID,
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    member: COLLEAGUE_MEMBER_ID,
    startDate: new Date('2026-07-01T00:00:00.000Z'),
    endDate: new Date('2026-07-02T00:00:00.000Z'),
    timezone: 'UTC',
    status: 'pending',
    note: COLLEAGUE_NOTE,
    unavailabilityReasonEntryId: REASON_ENTRY_ID,
    unavailabilityReasonValue: COLLEAGUE_REASON,
    decisionComment: null,
    submittedByUserId: '22222222-2222-4222-8222-222222222223',
    decidedByUserId: null,
    decidedAt: null,
    deletedAt: null,
  }],
  [EMPLOYEE_LEAVE_ID, {
    id: EMPLOYEE_LEAVE_ID,
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    member: EMPLOYEE_MEMBER_ID,
    startDate: new Date('2026-07-10T00:00:00.000Z'),
    endDate: new Date('2026-07-10T00:00:00.000Z'),
    timezone: 'UTC',
    status: 'pending',
    note: EMPLOYEE_NOTE,
    unavailabilityReasonEntryId: REASON_ENTRY_ID,
    unavailabilityReasonValue: 'own-appointment',
    decisionComment: null,
    submittedByUserId: EMPLOYEE_USER_ID,
    decidedByUserId: null,
    decidedAt: null,
    deletedAt: null,
  }],
])

let activeUserId = EMPLOYEE_USER_ID
let activeFeatures = EMPLOYEE_FEATURES

function matchesRecordWhere(record: StoredRecord, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, condition]) => {
    const value = record[key]
    if (condition && typeof condition === 'object' && !Array.isArray(condition) && !(condition instanceof Date)) {
      const operators = condition as Record<string, unknown>
      if ('$in' in operators) return Array.isArray(operators.$in) && operators.$in.includes(value)
      return false
    }
    return value === condition
  })
}

function createMemoryEntityManager() {
  const manager = {
    fork() {
      return manager
    },
    async transactional(work: (transaction: typeof manager) => Promise<void>) {
      await work(manager)
    },
    create(entity: unknown, data: StoredRecord) {
      const record = { ...data }
      if (entity === PlannerAvailabilityRule) availabilityRules.push(record)
      return record
    },
    persist() {
      return manager
    },
    async flush() {},
    async find(entity: unknown, where: Record<string, unknown>) {
      const source = entity === PlannerAvailabilityRule
        ? availabilityRules
        : entity === StaffTeamMember
          ? teamMembers
          : []
      return source.filter((record) => matchesRecordWhere(record, where))
    },
    async findOne(entity: unknown, where: Record<string, unknown>) {
      const rows = await manager.find(entity, where)
      return rows[0] ?? null
    },
    getRepository() {
      throw new Error('[internal] repository access is not part of this disclosure path')
    },
  }
  return manager
}

const entityManager = createMemoryEntityManager()

function propertyForColumn(column: string): string {
  return COLUMN_TO_PROPERTY[column] ?? column
}

function readColumn(record: StoredRecord, column: string): unknown {
  const property = propertyForColumn(column)
  if (property in record) return record[property]
  return record[column]
}

function matchesLeaf(record: StoredRecord, filter: NormalizedFilter): boolean {
  const value = readColumn(record, filter.field)
  switch (filter.op) {
    case 'eq':
      return value === filter.value
    case 'ne':
      return value !== filter.value
    case 'in':
      return Array.isArray(filter.value) && filter.value.includes(value)
    case 'nin':
      return Array.isArray(filter.value) && !filter.value.includes(value)
    case 'exists':
      return filter.value === false ? value == null : value != null
    default:
      return false
  }
}

function matchesNormalizedFilters(record: StoredRecord, filters: NormalizedFilter[]): boolean {
  const required = filters.filter((filter) => !filter.orGroup)
  if (!required.every((filter) => matchesLeaf(record, filter))) return false
  const groups = new Map<string, NormalizedFilter[]>()
  for (const filter of filters) {
    if (!filter.orGroup) continue
    const group = groups.get(filter.orGroup) ?? []
    group.push(filter)
    groups.set(filter.orGroup, group)
  }
  if (groups.size === 0) return true
  for (const group of groups.values()) {
    if (group.every((filter) => matchesLeaf(record, filter))) return true
  }
  return false
}

function organizationIdsFromQuery(options: { organizationId?: string; organizationIds?: Array<string | null> }): string[] | null {
  if (options.organizationIds !== undefined) {
    return options.organizationIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
  }
  if (typeof options.organizationId === 'string' && options.organizationId.length > 0) return [options.organizationId]
  return null
}

function projectRule(record: StoredRecord, fields: string[]): StoredRecord {
  const projected: StoredRecord = {}
  for (const field of fields) {
    if (field.startsWith('cf:')) continue
    projected[field] = readColumn(record, field)
  }
  return projected
}

const queryEngine = {
  async query(_entityId: string, options: {
    fields?: string[]
    filters?: Record<string, unknown>
    tenantId?: string
    organizationId?: string
    organizationIds?: Array<string | null>
    withDeleted?: boolean
    page?: { page?: number; pageSize?: number }
  }) {
    const organizationIds = organizationIdsFromQuery(options)
    const normalized = normalizeFilters(options.filters)
    const matched = availabilityRules.filter((record) => {
      if (options.tenantId && record.tenantId !== options.tenantId) return false
      if (organizationIds && !organizationIds.includes(String(record.organizationId))) return false
      if (!options.withDeleted && record.deletedAt != null) return false
      return matchesNormalizedFilters(record, normalized)
    })
    const page = options.page?.page ?? 1
    const pageSize = options.page?.pageSize ?? 50
    const start = (page - 1) * pageSize
    const fields = options.fields ?? []
    return {
      items: matched.slice(start, start + pageSize).map((record) => projectRule(record, fields)),
      total: matched.length,
      page,
      pageSize,
    }
  },
}

function installRequestDoubles() {
  const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server')
  getAuthFromRequest.mockImplementation(async () => ({
    sub: activeUserId,
    tenantId: TENANT_ID,
    orgId: ORGANIZATION_ID,
    isApiKey: false,
  }))

  const { resolveOrganizationScopeForRequest } = jest.requireMock(
    '@open-mercato/core/modules/directory/utils/organizationScope',
  )
  resolveOrganizationScopeForRequest.mockImplementation(async () => ({
    tenantId: TENANT_ID,
    selectedId: ORGANIZATION_ID,
    filterIds: [ORGANIZATION_ID],
    allowedIds: [ORGANIZATION_ID],
    selectionRejected: false,
  }))

  const rbacService = {
    async userHasAllFeatures(_userId: string, required: string[]) {
      return authorizeFeatures(required, {
        grantedFeatures: activeFeatures,
        scopeAllowed: true,
      })
    },
    async getGrantedFeatures() {
      return activeFeatures
    },
  }

  const container = {
    resolve(name: string) {
      if (name === 'queryEngine') return queryEngine
      if (name === 'em') return entityManager
      if (name === 'rbacService') return rbacService
      if (name === 'dataEngine') return { markOrmEntityChange() {} }
      if (name === 'eventBus') return { async emit() {} }
      throw new Error(`[internal] Unexpected container resolve: ${name}`)
    },
  }

  const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container')
  createRequestContainer.mockResolvedValue(container)
  return container
}

const { findOneWithDecryption, findWithDecryption } = jest.requireMock(
  '@open-mercato/shared/lib/encryption/find',
)

findOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
  if (entity === StaffLeaveRequest) {
    const id = typeof where.id === 'string' ? where.id : null
    const request = id ? leaveRequests.get(id) : undefined
    if (!request || request.deletedAt != null) return null
    if (where.tenantId && request.tenantId !== where.tenantId) return null
    if (where.organizationId && request.organizationId !== where.organizationId) return null
    return request
  }
  if (entity === StaffTeamMember) {
    const rows = teamMembers.filter((member) => matchesRecordWhere(member, where))
    return rows[0] ?? null
  }
  return null
})

findWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
  if (entity === StaffTeamMember) return teamMembers.filter((member) => matchesRecordWhere(member, where))
  if (entity === PlannerAvailabilityRule) return availabilityRules.filter((rule) => matchesRecordWhere(rule, where))
  if (entity === StaffLeaveRequest) {
    return Array.from(leaveRequests.values()).filter((request) => matchesRecordWhere(request, where))
  }
  return []
})

function signIn(userId: string, features: string[]) {
  activeUserId = userId
  activeFeatures = features
}

async function readAvailability(path: string) {
  const response = await GET(new Request(`http://localhost${path}`))
  const body = await response.text()
  return { status: response.status, body }
}

function rulesForMember(memberId: string): StoredRecord[] {
  return availabilityRules.filter((rule) => rule.subjectId === memberId && rule.organizationId === ORGANIZATION_ID)
}

function scheduleMarker(rule: StoredRecord): string {
  return String(rule.rrule).split('\n')[0] ?? ''
}

describe('availability list leave-note disclosure', () => {
  beforeAll(async () => {
    installRequestDoubles()
    await import('../../../staff/commands/leave-requests')
    const accept = commandRegistry.get('staff.leave-requests.accept')
    if (!accept) throw new Error('[internal] staff.leave-requests.accept is not registered')
    const container = installRequestDoubles()
    const ctx = {
      container,
      auth: {
        sub: MANAGER_USER_ID,
        tenantId: TENANT_ID,
        orgId: ORGANIZATION_ID,
      },
      selectedOrganizationId: ORGANIZATION_ID,
      organizationIds: [ORGANIZATION_ID],
      organizationScope: {
        tenantId: TENANT_ID,
        selectedId: ORGANIZATION_ID,
        filterIds: [ORGANIZATION_ID],
        allowedIds: [ORGANIZATION_ID],
      },
    }
    await accept.execute({ id: COLLEAGUE_LEAVE_ID }, ctx)
    await accept.execute({ id: EMPLOYEE_LEAVE_ID }, ctx)
    availabilityRules.push({
      id: '12121212-1212-4212-8212-121212121212',
      tenantId: TENANT_ID,
      organizationId: OTHER_ORGANIZATION_ID,
      subjectType: 'member',
      subjectId: COLLEAGUE_MEMBER_ID,
      timezone: 'UTC',
      rrule: 'DTSTART:20990101T000000Z\nDURATION:PT24H\nRRULE:FREQ=DAILY;COUNT=1',
      exdates: [],
      kind: 'unavailability',
      note: OTHER_ORGANIZATION_NOTE,
      unavailabilityReasonEntryId: REASON_ENTRY_ID,
      unavailabilityReasonValue: 'other-organization-reason',
      deletedAt: null,
    })
  })

  beforeEach(() => {
    signIn(EMPLOYEE_USER_ID, EMPLOYEE_FEATURES)
  })

  it('copies the approved leave note and reason onto each day rule', () => {
    const colleagueRules = rulesForMember(COLLEAGUE_MEMBER_ID).filter(
      (rule) => rule.organizationId === ORGANIZATION_ID && String(rule.rrule).includes('202607'),
    )
    expect(colleagueRules).toHaveLength(2)
    for (const rule of colleagueRules) {
      expect(rule.note).toBe(COLLEAGUE_NOTE)
      expect(rule.unavailabilityReasonValue).toBe(COLLEAGUE_REASON)
      expect(rule.kind).toBe('unavailability')
    }
    const ownRules = rulesForMember(EMPLOYEE_MEMBER_ID)
    expect(ownRules).toHaveLength(1)
    expect(ownRules[0]?.note).toBe(EMPLOYEE_NOTE)
  })

  it('hides another person leave note and reason from an employee listing every schedule', async () => {
    const colleagueRules = rulesForMember(COLLEAGUE_MEMBER_ID).filter((rule) => String(rule.rrule).includes('202607'))
    const result = await readAvailability('/api/planner/availability')
    expect(result.status).toBe(200)
    for (const rule of colleagueRules) {
      expect(result.body).toContain(scheduleMarker(rule))
      expect(result.body).toContain(String(rule.subjectId))
      expect(result.body).toContain('unavailability')
    }
    expect(result.body).toContain(EMPLOYEE_NOTE)
    expect(result.body).not.toContain(COLLEAGUE_NOTE)
    expect(result.body).not.toContain(COLLEAGUE_REASON)
    expect(result.body).not.toContain(OTHER_ORGANIZATION_NOTE)
    expect(result.body).not.toContain('DTSTART:20990101T000000Z')
  })

  it('hides the leave note when the employee filters the list to the colleague', async () => {
    const colleagueRules = rulesForMember(COLLEAGUE_MEMBER_ID).filter((rule) => String(rule.rrule).includes('202607'))
    const result = await readAvailability(
      `/api/planner/availability?subjectType=member&subjectIds=${COLLEAGUE_MEMBER_ID}`,
    )
    expect(result.status).toBe(200)
    for (const rule of colleagueRules) {
      expect(result.body).toContain(String(rule.id))
      expect(result.body).toContain(scheduleMarker(rule))
    }
    expect(result.body).not.toContain(COLLEAGUE_NOTE)
    expect(result.body).not.toContain(COLLEAGUE_REASON)
    expect(result.body).not.toContain(EMPLOYEE_NOTE)
  })

  it('hides the leave note when the employee fetches the colleague rule by id', async () => {
    const rule = rulesForMember(COLLEAGUE_MEMBER_ID).find((entry) => String(entry.rrule).includes('20260701'))
    expect(rule).toBeTruthy()
    const result = await readAvailability(`/api/planner/availability?ids=${encodeURIComponent(String(rule?.id))}`)
    expect(result.status).toBe(200)
    expect(result.body).toContain(String(rule?.id))
    expect(result.body).toContain(scheduleMarker(rule as StoredRecord))
    expect(result.body).not.toContain(COLLEAGUE_NOTE)
    expect(result.body).not.toContain(COLLEAGUE_REASON)
  })

  it('hides the leave note from schedule exports, including a full export', async () => {
    const colleagueRules = rulesForMember(COLLEAGUE_MEMBER_ID).filter((rule) => String(rule.rrule).includes('202607'))
    for (const path of [
      '/api/planner/availability?format=json',
      '/api/planner/availability?format=csv',
      '/api/planner/availability?format=json&exportScope=full',
    ]) {
      const result = await readAvailability(path)
      expect(result.status).toBe(200)
      for (const rule of colleagueRules) {
        expect(result.body).toContain(scheduleMarker(rule))
      }
      expect(result.body).toContain(EMPLOYEE_NOTE)
      expect(result.body).not.toContain(COLLEAGUE_NOTE)
      expect(result.body).not.toContain(COLLEAGUE_REASON)
    }
  })

  it('still returns the leave note to someone allowed to manage leave requests', async () => {
    signIn(MANAGER_USER_ID, MANAGER_FEATURES)
    const result = await readAvailability('/api/planner/availability')
    expect(result.status).toBe(200)
    expect(result.body).toContain(COLLEAGUE_NOTE)
    expect(result.body).toContain(COLLEAGUE_REASON)
    expect(result.body).toContain(EMPLOYEE_NOTE)
    expect(result.body).not.toContain(OTHER_ORGANIZATION_NOTE)
  })
})
