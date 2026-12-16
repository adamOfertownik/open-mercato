process.env.TZ = 'UTC'

/**
 * An employee granted the default manage-my-availability feature, and not
 * manage-my-unavailability, must not be able to erase an administrator's
 * repeating unavailability by saving weekly hours. Scheduling that reads the
 * surviving rules must still withhold the blocked interval.
 */

import { randomUUID } from 'node:crypto'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { buildScopedWhere } from '@open-mercato/shared/lib/api/crud'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { PlannerAvailabilityRule } from '../../data/entities'
import { DefaultPlannerAvailabilityService } from '../../services/plannerAvailabilityService'
import { setup as plannerSetup } from '../../setup'
import { StaffTeamMember } from '../../../staff/data/entities'
import { resolveAvailabilityWriteAccess } from '../../../staff/lib/availabilityAccess'
import { setup as staffSetup } from '../../../staff/setup'
import '../../commands/availability-weekly'
import { POST as replaceWeekly } from '../availability-weekly'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const MEMBER_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_MEMBER_ID = '44444444-4444-4444-8444-444444444444'
const EMPLOYEE_USER_ID = '55555555-5555-4555-8555-555555555555'
const ADMIN_USER_ID = '66666666-6666-4666-8666-666666666666'
const WEEKLY_UNAVAILABILITY_ID = '77777777-7777-4777-8777-777777777777'
const DAILY_UNAVAILABILITY_ID = '88888888-8888-4888-8888-888888888888'
const ONCE_UNAVAILABILITY_ID = '99999999-9999-4999-8999-999999999999'
const WEEKLY_AVAILABILITY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_MEMBER_UNAVAILABILITY_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const WEEKLY_UNAVAILABILITY_RRULE = 'DTSTART:20240101T090000Z\nDURATION:PT8H\nRRULE:FREQ=WEEKLY;BYDAY=MO'
const DAILY_UNAVAILABILITY_RRULE = 'DTSTART:20240101T090000Z\nDURATION:PT8H\nRRULE:FREQ=DAILY'
const ONCE_UNAVAILABILITY_RRULE = 'DTSTART:20240103T090000Z\nDURATION:PT8H\nRRULE:FREQ=DAILY;COUNT=1'
const WEEKLY_AVAILABILITY_RRULE = 'DTSTART:20240101T090000Z\nDURATION:PT8H\nRRULE:FREQ=WEEKLY;BYDAY=MO'
const OTHER_MEMBER_UNAVAILABILITY_RRULE = 'DTSTART:20240101T090000Z\nDURATION:PT8H\nRRULE:FREQ=WEEKLY;BYDAY=MO'

const ENTITY = Symbol('entity')

type StoredRule = {
  id: string
  tenantId: string
  organizationId: string
  subjectType: 'member' | 'resource' | 'ruleset'
  subjectId: string
  timezone: string
  rrule: string
  exdates: string[]
  kind: 'availability' | 'unavailability'
  note: string | null
  deletedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

type AuthState = {
  sub: string
  tenantId: string
  orgId: string
  isApiKey?: boolean
}

const harness: {
  rows: Array<{ entity: Function; record: Record<string, unknown> }>
  grants: string[]
  auth: AuthState
} = {
  rows: [],
  grants: [],
  auth: { sub: EMPLOYEE_USER_ID, tenantId: TENANT_ID, orgId: ORGANIZATION_ID },
}

function tag(entity: Function, record: Record<string, unknown>): Record<string, unknown> {
  Object.defineProperty(record, ENTITY, { value: entity, enumerable: false })
  return record
}

function entityOf(record: Record<string, unknown>): Function | undefined {
  return (record as Record<symbol, Function | undefined>)[ENTITY]
}

function matchesValue(actual: unknown, expected: unknown): boolean {
  if (expected === null || expected === undefined) return actual == null
  if (expected instanceof Date) {
    return actual instanceof Date && actual.getTime() === expected.getTime()
  }
  if (typeof expected === 'object') {
    const operators = expected as Record<string, unknown>
    if (Array.isArray(operators.$in)) return operators.$in.some((item) => matchesValue(actual, item))
    if ('$eq' in operators) return matchesValue(actual, operators.$eq)
    if ('$ne' in operators) return !matchesValue(actual, operators.$ne)
  }
  return actual === expected
}

function matches(record: Record<string, unknown>, where: object): boolean {
  return Object.entries(where).every(([key, expected]) => matchesValue(record[key], expected))
}

function memoryEm() {
  const em = {
    fork() {
      return em
    },
    async transactional<T>(callback: (trx: typeof em) => Promise<T>): Promise<T> {
      return callback(em)
    },
    async find(entity: Function, where: object) {
      return harness.rows
        .filter((row) => row.entity === entity && matches(row.record, where))
        .map((row) => row.record)
    },
    async findOne(entity: Function, where: object) {
      const found = await em.find(entity, where)
      return found[0] ?? null
    },
    create(entity: Function, data: Record<string, unknown>) {
      const record = tag(entity, {
        id: typeof data.id === 'string' ? data.id : randomUUID(),
        deletedAt: null,
        ...data,
      })
      return record
    },
    persist(value: Record<string, unknown> | Array<Record<string, unknown>>) {
      const records = Array.isArray(value) ? value : [value]
      for (const record of records) {
        const entity = entityOf(record)
        if (!entity) continue
        const existing = harness.rows.find((row) => row.record === record || row.record.id === record.id)
        if (!existing) harness.rows.push({ entity, record })
      }
      return em
    },
    async flush() {},
    getMetadata() {
      return undefined
    },
  }
  return em
}

function containerFor(em: ReturnType<typeof memoryEm>) {
  const commandBus = new CommandBus()
  const registrations = new Map<string, unknown>([
    ['em', em],
    ['commandBus', commandBus],
    ['availabilityAccessResolver', { resolveAvailabilityWriteAccess }],
    ['rbacService', {
      async userHasAllFeatures(
        _userId: string,
        required: string[],
        _scope: { tenantId: string | null; organizationId: string | null },
      ) {
        return authorizeFeatures(required, {
          grantedFeatures: harness.grants,
          unrestricted: false,
          scopeAllowed: true,
        })
      },
    }],
  ])
  return {
    hasRegistration(name: string) {
      return registrations.has(name)
    },
    resolve(name: string) {
      if (!registrations.has(name)) throw new Error(`unregistered:${name}`)
      return registrations.get(name)
    },
  }
}

const em = memoryEm()
const container = containerFor(em)

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => harness.auth),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: ORGANIZATION_ID,
    filterIds: [ORGANIZATION_ID],
    allowedIds: null,
    tenantId: TENANT_ID,
  })),
}))

function roleGrants(setup: { defaultRoleFeatures?: Record<string, string[]> }, role: string): string[] {
  return [...(setup.defaultRoleFeatures?.[role] ?? [])]
}

const employeeGrants = [
  ...roleGrants(staffSetup, 'employee'),
  ...roleGrants(plannerSetup, 'employee'),
]

const adminGrants = [
  ...roleGrants(staffSetup, 'admin'),
  ...roleGrants(plannerSetup, 'admin'),
]

function seedRule(overrides: Partial<StoredRule> & Pick<StoredRule, 'id' | 'subjectId' | 'rrule' | 'kind'>): StoredRule {
  const now = new Date('2024-01-01T00:00:00.000Z')
  const record: StoredRule = {
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    subjectType: 'member',
    timezone: 'UTC',
    exdates: [],
    note: null,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
  harness.rows.push({ entity: PlannerAvailabilityRule, record: tag(PlannerAvailabilityRule, record) })
  return record
}

function seedMember(userId: string, memberId: string) {
  const record = tag(StaffTeamMember, {
    id: memberId,
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    userId,
    deletedAt: null,
  })
  harness.rows.push({ entity: StaffTeamMember, record })
}

function resetStore() {
  harness.rows = []
  seedMember(EMPLOYEE_USER_ID, MEMBER_ID)
  seedRule({
    id: WEEKLY_AVAILABILITY_ID,
    subjectId: MEMBER_ID,
    rrule: WEEKLY_AVAILABILITY_RRULE,
    kind: 'availability',
  })
  seedRule({
    id: WEEKLY_UNAVAILABILITY_ID,
    subjectId: MEMBER_ID,
    rrule: WEEKLY_UNAVAILABILITY_RRULE,
    kind: 'unavailability',
    note: 'admin weekly block',
  })
  seedRule({
    id: DAILY_UNAVAILABILITY_ID,
    subjectId: MEMBER_ID,
    rrule: DAILY_UNAVAILABILITY_RRULE,
    kind: 'unavailability',
    note: 'admin daily block',
  })
  seedRule({
    id: ONCE_UNAVAILABILITY_ID,
    subjectId: MEMBER_ID,
    rrule: ONCE_UNAVAILABILITY_RRULE,
    kind: 'unavailability',
    note: 'admin one-off block',
  })
  seedRule({
    id: OTHER_MEMBER_UNAVAILABILITY_ID,
    subjectId: OTHER_MEMBER_ID,
    rrule: OTHER_MEMBER_UNAVAILABILITY_RRULE,
    kind: 'unavailability',
    note: 'other member block',
  })
}

function ruleById(id: string): StoredRule | undefined {
  return harness.rows.find((row) => row.entity === PlannerAvailabilityRule && row.record.id === id)?.record as StoredRule | undefined
}

function activeRulesFor(subjectId: string): StoredRule[] {
  const where = buildScopedWhere(
    { subjectType: 'member', subjectId },
    {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      orgField: 'organizationId',
      tenantField: 'tenantId',
      softDeleteField: 'deletedAt',
    },
  )
  return harness.rows
    .filter((row) => row.entity === PlannerAvailabilityRule && matches(row.record, where))
    .map((row) => row.record as StoredRule)
}

function intervalCovered(windows: Array<{ start: Date; end: Date }>, start: Date, end: Date): boolean {
  const startMs = start.getTime()
  const endMs = end.getTime()
  const slices = windows
    .map((window) => ({
      start: Math.max(window.start.getTime(), startMs),
      end: Math.min(window.end.getTime(), endMs),
    }))
    .filter((slice) => slice.end > slice.start)
    .sort((left, right) => left.start - right.start)
  let cursor = startMs
  for (const slice of slices) {
    if (slice.start > cursor) return false
    cursor = Math.max(cursor, slice.end)
    if (cursor >= endMs) return true
  }
  return cursor >= endMs
}

function scheduledWindows(rules: StoredRule[], range: { start: Date; end: Date }) {
  return new DefaultPlannerAvailabilityService().getMergedAvailabilityWindows({
    rules: rules.map((rule) => ({
      id: rule.id,
      rrule: rule.rrule,
      exdates: rule.exdates,
      kind: rule.kind,
      note: rule.note,
    })),
    range,
  })
}

function mondayBlocksStillWithheld(subjectId: string) {
  const active = activeRulesFor(subjectId)
  const range = {
    start: new Date('2024-01-01T00:00:00.000Z'),
    end: new Date(Date.now() + 21 * 24 * 60 * 60 * 1000),
  }
  const merged = scheduledWindows(active, range)
  const availabilityOnly = scheduledWindows(
    active.filter((rule) => rule.kind !== 'unavailability'),
    range,
  )
  const mondayHours = availabilityOnly.filter((window) => window.start.getUTCDay() === 1)
  if (mondayHours.length === 0) {
    return active.some((rule) => rule.kind === 'unavailability')
  }
  return mondayHours.every((window) => {
    const overlapStart = new Date(window.start)
    overlapStart.setUTCHours(9, 0, 0, 0)
    const overlapEnd = new Date(window.start)
    overlapEnd.setUTCHours(17, 0, 0, 0)
    const start = overlapStart < window.start ? window.start : overlapStart
    const end = overlapEnd > window.end ? window.end : overlapEnd
    if (end <= start) return true
    return !intervalCovered(merged, start, end)
  })
}

function weeklyRequest(subjectId: string) {
  return new Request('https://example.test/api/planner/availability-weekly', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      subjectType: 'member',
      subjectId,
      timezone: 'UTC',
      windows: [{ weekday: 1, start: '09:00', end: '17:00' }],
    }),
  })
}

describe('weekly availability replacement preserves unavailability without that permission', () => {
  beforeEach(() => {
    resetStore()
    harness.grants = employeeGrants
    harness.auth = { sub: EMPLOYEE_USER_ID, tenantId: TENANT_ID, orgId: ORGANIZATION_ID }
  })

  it('does not erase an administrator weekly or daily unavailability block when the employee saves their own weekly hours', async () => {
    const response = await replaceWeekly(weeklyRequest(MEMBER_ID))
    expect(response.status).toBeLessThan(500)

    expect(ruleById(WEEKLY_UNAVAILABILITY_ID)?.deletedAt ?? null).toBeNull()
    expect(ruleById(DAILY_UNAVAILABILITY_ID)?.deletedAt ?? null).toBeNull()
    expect(ruleById(ONCE_UNAVAILABILITY_ID)?.deletedAt ?? null).toBeNull()
    expect(ruleById(OTHER_MEMBER_UNAVAILABILITY_ID)?.deletedAt ?? null).toBeNull()

    const active = activeRulesFor(MEMBER_ID)
    expect(active.some((rule) => rule.id === WEEKLY_UNAVAILABILITY_ID && rule.kind === 'unavailability')).toBe(true)
    expect(active.some((rule) => rule.id === DAILY_UNAVAILABILITY_ID && rule.kind === 'unavailability')).toBe(true)
    expect(mondayBlocksStillWithheld(MEMBER_ID)).toBe(true)
  })

  it('does not erase another member unavailability when the employee posts that member id', async () => {
    const response = await replaceWeekly(weeklyRequest(OTHER_MEMBER_ID))
    expect(response.status).toBeLessThan(500)

    expect(ruleById(OTHER_MEMBER_UNAVAILABILITY_ID)?.deletedAt ?? null).toBeNull()
    expect(ruleById(WEEKLY_UNAVAILABILITY_ID)?.deletedAt ?? null).toBeNull()
    expect(ruleById(DAILY_UNAVAILABILITY_ID)?.deletedAt ?? null).toBeNull()
    expect(activeRulesFor(OTHER_MEMBER_ID).some((rule) => rule.id === OTHER_MEMBER_UNAVAILABILITY_ID)).toBe(true)
    expect(mondayBlocksStillWithheld(OTHER_MEMBER_ID)).toBe(true)
  })

  it('still lets a caller with manage-my-unavailability replace their own repeating unavailability', async () => {
    harness.grants = [...employeeGrants, 'staff.my_availability.unavailability']
    const response = await replaceWeekly(weeklyRequest(MEMBER_ID))
    expect(response.status).toBe(200)

    expect(ruleById(WEEKLY_UNAVAILABILITY_ID)?.deletedAt).toBeInstanceOf(Date)
    expect(ruleById(DAILY_UNAVAILABILITY_ID)?.deletedAt).toBeInstanceOf(Date)
    expect(ruleById(OTHER_MEMBER_UNAVAILABILITY_ID)?.deletedAt ?? null).toBeNull()

    const active = activeRulesFor(MEMBER_ID)
    const range = {
      start: new Date('2024-01-01T00:00:00.000Z'),
      end: new Date(Date.now() + 21 * 24 * 60 * 60 * 1000),
    }
    const merged = scheduledWindows(active, range)
    const opened = merged.some((window) => intervalCovered([window], window.start, window.end) && window.start.getUTCDay() === 1)
    expect(active.some((rule) => rule.kind === 'unavailability' && rule.id === WEEKLY_UNAVAILABILITY_ID)).toBe(false)
    expect(opened || merged.length > 0).toBe(true)
  })

  it('still lets manage-all availability replace repeating unavailability for a member', async () => {
    harness.grants = adminGrants
    harness.auth = { sub: ADMIN_USER_ID, tenantId: TENANT_ID, orgId: ORGANIZATION_ID }
    const response = await replaceWeekly(weeklyRequest(MEMBER_ID))
    expect(response.status).toBe(200)

    expect(ruleById(WEEKLY_UNAVAILABILITY_ID)?.deletedAt).toBeInstanceOf(Date)
    expect(ruleById(DAILY_UNAVAILABILITY_ID)?.deletedAt).toBeInstanceOf(Date)
    expect(ruleById(OTHER_MEMBER_UNAVAILABILITY_ID)?.deletedAt ?? null).toBeNull()

    const merged = scheduledWindows(activeRulesFor(MEMBER_ID), {
      start: new Date('2024-01-01T00:00:00.000Z'),
      end: new Date(Date.now() + 21 * 24 * 60 * 60 * 1000),
    })
    expect(merged.some((window) => window.start.getUTCDay() === 1 && window.end > window.start)).toBe(true)
  })
})
