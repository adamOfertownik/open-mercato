import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { normalizeFilters, type NormalizedFilter } from '@open-mercato/shared/lib/query/join-utils'
import { PlannerAvailabilityRule } from '../../data/entities'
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
const USER_ID = '11111111-1111-4111-8111-111111111111'
const OWN_MEMBER_ID = '33333333-3333-4333-8333-333333333333'
const COLLEAGUE_MEMBER_ID = '22222222-2222-4222-8222-222222222222'
const RULESET_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const REASON_ENTRY_ID = '99999999-9999-4999-8999-999999999999'
const COLLEAGUE_RULE_ID = 'c0000000-0000-4000-8000-000000000001'

const COLLEAGUE_NOTE = 'colleague-private-leave-note'
const COLLEAGUE_REASON = 'colleague-private-reason'
const OWN_NOTE = 'own-leave-note'
const RULESET_NOTE = 'ruleset-public-holiday-note'

const EMPLOYEE_FEATURES = ['planner.view', 'staff.my_availability.manage']

const COLUMN_TO_PROPERTY: Record<string, string> = {
  tenant_id: 'tenantId',
  organization_id: 'organizationId',
  subject_type: 'subjectType',
  subject_id: 'subjectId',
  unavailability_reason_entry_id: 'unavailabilityReasonEntryId',
  unavailability_reason_value: 'unavailabilityReasonValue',
  created_at: 'createdAt',
  updated_at: 'updatedAt',
  deleted_at: 'deletedAt',
}

type StoredRule = Record<string, unknown>

function makeRule(id: string, subjectType: string, subjectId: string, note: string, reason: string | null): StoredRule {
  return {
    id,
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    subjectType,
    subjectId,
    timezone: 'UTC',
    rrule: `DTSTART:20260701T000000Z\nDURATION:PT24H\nRRULE:FREQ=DAILY;COUNT=1;X-ID=${id}`,
    exdates: [],
    kind: 'unavailability',
    note,
    unavailabilityReasonEntryId: reason ? REASON_ENTRY_ID : null,
    unavailabilityReasonValue: reason,
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
    updatedAt: new Date('2026-06-01T00:00:00.000Z'),
    deletedAt: null,
  }
}

const rules: StoredRule[] = [
  makeRule(COLLEAGUE_RULE_ID, 'member', COLLEAGUE_MEMBER_ID, COLLEAGUE_NOTE, COLLEAGUE_REASON),
  makeRule('c0000000-0000-4000-8000-000000000002', 'member', OWN_MEMBER_ID, OWN_NOTE, 'own-reason'),
  makeRule('c0000000-0000-4000-8000-000000000003', 'ruleset', RULESET_ID, RULESET_NOTE, null),
]

let activeFeatures: string[] = EMPLOYEE_FEATURES
let resolverRegistered = true

function readColumn(rule: StoredRule, column: string): unknown {
  return rule[COLUMN_TO_PROPERTY[column] ?? column]
}

function matchesLeaf(rule: StoredRule, filter: NormalizedFilter): boolean {
  const value = readColumn(rule, filter.field)
  if (filter.op === 'eq') return value === filter.value
  if (filter.op === 'in') return Array.isArray(filter.value) && filter.value.includes(value)
  return false
}

const queryEngine = {
  async query(_entityId: string, options: { fields?: string[]; filters?: Record<string, unknown> }) {
    const normalized = normalizeFilters(options.filters)
    const matched = rules.filter((rule) => normalized.every((filter) => matchesLeaf(rule, filter)))
    const fields = options.fields ?? []
    return {
      items: matched.map((rule) => Object.fromEntries(fields.map((field) => [field, readColumn(rule, field)]))),
      total: matched.length,
    }
  },
}

function matchesWhere(rule: StoredRule, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (condition && typeof condition === 'object' && '$in' in (condition as Record<string, unknown>)) {
      const list = (condition as { $in: unknown[] }).$in
      return list.includes(rule[key])
    }
    return rule[key] === condition
  })
}

beforeAll(() => {
  const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server')
  getAuthFromRequest.mockImplementation(async () => ({
    sub: USER_ID,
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
  const { findWithDecryption } = jest.requireMock('@open-mercato/shared/lib/encryption/find')
  findWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
    if (entity !== PlannerAvailabilityRule) return []
    return rules.filter((rule) => matchesWhere(rule, where))
  })
  const rbacService = {
    async userHasAllFeatures(_userId: string, required: string[]) {
      return authorizeFeatures(required, { grantedFeatures: activeFeatures, scopeAllowed: true })
    },
    async getGrantedFeatures() {
      return activeFeatures
    },
  }
  const availabilityAccessResolver = {
    async resolveAvailabilityWriteAccess() {
      return {
        canManageAll: false,
        canManageSelf: true,
        canManageUnavailability: false,
        memberId: OWN_MEMBER_ID,
        tenantId: TENANT_ID,
        organizationId: ORGANIZATION_ID,
      }
    },
  }
  const container = {
    resolve(name: string, options?: { allowUnregistered?: boolean }) {
      if (name === 'queryEngine') return queryEngine
      if (name === 'em') return {}
      if (name === 'rbacService') return rbacService
      if (name === 'availabilityAccessResolver') {
        if (resolverRegistered) return availabilityAccessResolver
        if (options?.allowUnregistered) return undefined
      }
      throw new Error(`[internal] Unexpected container resolve: ${name}`)
    },
  }
  const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container')
  createRequestContainer.mockImplementation(async () => ({ ...container }))
})

beforeEach(() => {
  activeFeatures = EMPLOYEE_FEATURES
  resolverRegistered = true
})

async function readAvailability(path: string) {
  const response = await GET(new Request(`http://localhost${path}`))
  return { status: response.status, body: await response.text() }
}

describe('availability list note visibility', () => {
  it('hides other members notes and reasons but keeps schedules, own notes and ruleset notes', async () => {
    const result = await readAvailability('/api/planner/availability')
    expect(result.status).toBe(200)
    const payload = JSON.parse(result.body) as { items: Array<Record<string, unknown>> }
    const colleague = payload.items.find((item) => item.subject_id === COLLEAGUE_MEMBER_ID)
    expect(colleague).toMatchObject({
      kind: 'unavailability',
      note: null,
      unavailability_reason_entry_id: null,
      unavailability_reason_value: null,
    })
    expect(String(colleague?.rrule)).toContain(COLLEAGUE_RULE_ID)
    expect(payload.items.find((item) => item.subject_id === OWN_MEMBER_ID)?.note).toBe(OWN_NOTE)
    expect(payload.items.find((item) => item.subject_id === RULESET_ID)?.note).toBe(RULESET_NOTE)
    expect(result.body).not.toContain(COLLEAGUE_NOTE)
    expect(result.body).not.toContain(COLLEAGUE_REASON)
  })

  it.each([
    `/api/planner/availability?subjectType=member&subjectIds=${COLLEAGUE_MEMBER_ID}`,
    `/api/planner/availability?ids=${COLLEAGUE_RULE_ID}`,
    '/api/planner/availability?format=json',
    '/api/planner/availability?format=csv',
    '/api/planner/availability?format=json&exportScope=full',
    '/api/planner/availability?format=csv&full=true',
  ])('hides the colleague note for %s', async (path) => {
    const result = await readAvailability(path)
    expect(result.status).toBe(200)
    expect(result.body).toContain(COLLEAGUE_RULE_ID)
    expect(result.body).not.toContain(COLLEAGUE_NOTE)
    expect(result.body).not.toContain(COLLEAGUE_REASON)
    expect(result.body).not.toContain(REASON_ENTRY_ID)
  })

  it.each([
    '/api/planner/availability?filter[conditions][0][field]=note&filter[conditions][0][op]=contains&filter[conditions][0][value]=private',
    '/api/planner/availability?filter[conditions][0][field]=unavailability_reason_value&filter[conditions][0][op]=is&filter[conditions][0][value]=x',
    '/api/planner/availability?filter[conditions][0][field]=unavailabilityReasonEntryId&filter[conditions][0][op]=is&filter[conditions][0][value]=x',
    '/api/planner/availability?sortField=note',
    '/api/planner/availability?sort=unavailability_reason_value',
  ])('refuses to filter or sort by note fields for %s', async (path) => {
    const result = await readAvailability(path)
    expect(result.status).toBe(403)
    expect(result.body).not.toContain(COLLEAGUE_NOTE)
  })

  it('still lets a leave manager sort by note', async () => {
    activeFeatures = [...EMPLOYEE_FEATURES, 'staff.leave_requests.manage']
    const result = await readAvailability('/api/planner/availability?sortField=note')
    expect(result.status).toBe(200)
    expect(result.body).toContain(COLLEAGUE_NOTE)
  })

  it('hides every member note when the staff access resolver is not registered', async () => {
    resolverRegistered = false
    const result = await readAvailability('/api/planner/availability')
    expect(result.status).toBe(200)
    expect(result.body).toContain(COLLEAGUE_RULE_ID)
    expect(result.body).not.toContain(COLLEAGUE_NOTE)
    expect(result.body).not.toContain(OWN_NOTE)
    expect(result.body).toContain(RULESET_NOTE)
  })

  it.each([
    ['staff.leave_requests.manage'],
    ['planner.manage_availability'],
    ['planner.*'],
  ])('returns every note to a caller holding %s', async (feature) => {
    activeFeatures = [...EMPLOYEE_FEATURES, feature]
    for (const path of ['/api/planner/availability', '/api/planner/availability?format=csv']) {
      const result = await readAvailability(path)
      expect(result.status).toBe(200)
      expect(result.body).toContain(COLLEAGUE_NOTE)
      expect(result.body).toContain(COLLEAGUE_REASON)
      expect(result.body).toContain(OWN_NOTE)
    }
  })
})
