import { randomUUID } from 'crypto'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { hasAllFeatures } from '@open-mercato/shared/security/features'
import { Message, MessageObject, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import { buildMessageObjectActionId } from '@open-mercato/core/modules/messages/lib/actions'
import { registerMessageObjectTypes } from '@open-mercato/core/modules/messages/lib/message-objects-registry'
import { messageObjectTypes as staffMessageObjectTypes } from '@open-mercato/core/modules/staff/message-objects'
import { PlannerAvailabilityRule } from '@open-mercato/core/modules/planner/data/entities'
import { StaffLeaveRequest } from '@open-mercato/core/modules/staff/data/entities'
import { setup as messagesSetup } from '@open-mercato/core/modules/messages/setup'
import { setup as staffSetup } from '@open-mercato/core/modules/staff/setup'
import '@open-mercato/core/modules/messages/commands/actions'
import '@open-mercato/core/modules/staff/commands/leave-requests'

process.env.TENANT_DATA_ENCRYPTION = 'false'

const TENANT_ID = '55555555-5555-4555-8555-555555555555'
const ORGANIZATION_ID = '66666666-6666-4666-8666-666666666666'
const EMPLOYEE_USER_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_USER_ID = '99999999-9999-4999-8999-999999999999'
const OWN_MEMBER_ID = '88888888-8888-4888-8888-888888888888'
const OTHER_MEMBER_ID = '77777777-7777-4777-8777-777777777777'

const EMPLOYEE_GRANTS = [
  ...(messagesSetup.defaultRoleFeatures?.employee ?? []),
  ...(staffSetup.defaultRoleFeatures?.employee ?? []),
]
const LEAVE_MANAGER_GRANTS = [...EMPLOYEE_GRANTS, 'staff.leave_requests.manage']

type Row = Record<string, unknown>

type LeaveRow = Row & {
  id: string
  status: string
  member: { id: string }
  decisionComment: string | null
  decidedByUserId: string | null
  decidedAt: Date | null
  deletedAt: null
}

type RuleRow = Row & {
  id: string
  subjectId: string
  kind: string
  deletedAt: Date | null
}

type MessageRow = Row & {
  id: string
  actionTaken: string | null
  actionTakenByUserId: string | null
  actionTakenAt: Date | null
  actionResult: Record<string, unknown> | null
  deletedAt: null
}

function employeeCan(feature: string): boolean {
  return hasAllFeatures(EMPLOYEE_GRANTS, [feature])
}

function readWhere(where: unknown): Record<string, unknown> {
  if (!where || typeof where !== 'object' || Array.isArray(where)) return {}
  return where as Record<string, unknown>
}

function rowMatches(row: Row, where: unknown): boolean {
  return Object.entries(readWhere(where)).every(([key, value]) => {
    if (value && typeof value === 'object' && !Array.isArray(value) && '$in' in value) {
      const list = (value as { $in?: unknown[] }).$in
      return Array.isArray(list) && list.includes(row[key])
    }
    return row[key] === value
  })
}

function createLeaveRequest(params: {
  memberId: string
  submittedByUserId: string
}): LeaveRow {
  const day = new Date('2026-06-15T00:00:00.000Z')
  return {
    id: randomUUID(),
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    member: { id: params.memberId },
    startDate: day,
    endDate: day,
    timezone: 'UTC',
    status: 'pending',
    unavailabilityReasonEntryId: null,
    unavailabilityReasonValue: null,
    note: null,
    decisionComment: null,
    submittedByUserId: params.submittedByUserId,
    decidedByUserId: null,
    decidedAt: null,
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
    updatedAt: new Date('2026-06-01T00:00:00.000Z'),
    deletedAt: null,
  }
}

function createStore(grants: string[]) {
  const leaveRequests: LeaveRow[] = []
  const rules: RuleRow[] = []
  const messages: MessageRow[] = []
  const recipients: Row[] = []
  const objects: Row[] = []

  const findRows = (entity: unknown): Row[] => {
    if (entity === StaffLeaveRequest) return leaveRequests
    if (entity === PlannerAvailabilityRule) return rules
    if (entity === Message) return messages
    if (entity === MessageRecipient) return recipients
    if (entity === MessageObject) return objects
    return []
  }

  const em = {
    async findOne(entity: unknown, where: unknown) {
      return findRows(entity).find((row) => rowMatches(row, where)) ?? null
    },
    async find(entity: unknown, where: unknown) {
      return findRows(entity).filter((row) => rowMatches(row, where))
    },
    create(_entity: unknown, data: Row) {
      return { ...data }
    },
    persist(entity: Row) {
      if (typeof entity.rrule === 'string' && !rules.includes(entity as RuleRow)) {
        rules.push(entity as RuleRow)
      }
      return em
    },
    async flush() {
      return undefined
    },
    async nativeUpdate(entity: unknown, where: unknown, patch: Row) {
      const matches = findRows(entity).filter((row) => rowMatches(row, where))
      for (const row of matches) Object.assign(row, patch)
      return matches.length
    },
    async transactional(work: (trx: typeof em) => Promise<unknown>) {
      return work(em)
    },
    fork() {
      return em
    },
  }

  const dataEngine = {
    markOrmEntityChange() {
      return undefined
    },
    async flushOrmEntityChanges() {
      return undefined
    },
  }

  const rbacService = {
    async userHasAllFeatures(_userId: string, required: string[]) {
      return hasAllFeatures(grants, required)
    },
    async getGrantedFeatures() {
      return [...grants]
    },
  }

  const commandBus = new CommandBus()
  const container = {
    resolve(name: string) {
      if (name === 'em') return em
      if (name === 'commandBus') return commandBus
      if (name === 'dataEngine') return dataEngine
      if (name === 'rbacService') return rbacService
      throw new Error(`[internal] test container has no ${name}`)
    },
  }

  function addMessage(params: {
    actionData?: Record<string, unknown> | null
    sourceEntityId?: string | null
    objects?: Row[]
  }): MessageRow {
    const message: MessageRow = {
      id: randomUUID(),
      type: 'default',
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      sourceEntityId: params.sourceEntityId ?? null,
      sourceEntityType: params.sourceEntityId ? 'staff:staff_leave_request' : null,
      threadId: null,
      parentMessageId: null,
      sentAt: new Date(),
      deletedAt: null,
      actionTaken: null,
      actionTakenByUserId: null,
      actionTakenAt: null,
      actionResult: null,
      updatedAt: new Date(),
      actionData: params.actionData ?? null,
    }
    messages.push(message)
    recipients.push({
      id: randomUUID(),
      messageId: message.id,
      recipientUserId: EMPLOYEE_USER_ID,
      deletedAt: null,
    })
    for (const object of params.objects ?? []) {
      objects.push({ ...object, messageId: message.id, id: object.id ?? randomUUID() })
    }
    return message
  }

  async function executeAction(messageId: string, actionId: string, payload: Record<string, unknown>) {
    const ctx = {
      container,
      auth: {
        sub: EMPLOYEE_USER_ID,
        tenantId: TENANT_ID,
        orgId: ORGANIZATION_ID,
        features: grants,
        isSuperAdmin: false,
      },
      organizationScope: null,
      selectedOrganizationId: ORGANIZATION_ID,
      organizationIds: [ORGANIZATION_ID],
      request: null,
    }
    try {
      await commandBus.execute('messages.actions.execute', {
        input: {
          messageId,
          actionId,
          payload,
          tenantId: TENANT_ID,
          organizationId: ORGANIZATION_ID,
          userId: EMPLOYEE_USER_ID,
        },
        ctx,
      })
    } catch {
      // A refusal leaves the leave request pending. A write that happened
      // before the failure is still visible on the stored rows.
    }
  }

  return { leaveRequests, rules, addMessage, executeAction }
}

function expectUntouched(request: LeaveRow) {
  expect(request.status).toBe('pending')
  expect(request.decisionComment).toBeNull()
  expect(request.decidedByUserId).toBeNull()
  expect(request.decidedAt).toBeNull()
}

function rulesFor(rules: RuleRow[], memberId: string) {
  return rules.filter((rule) => rule.subjectId === memberId && rule.kind === 'unavailability' && rule.deletedAt == null)
}

beforeAll(() => {
  registerMessageObjectTypes(staffMessageObjectTypes)
  expect(commandRegistry.get('messages.actions.execute')).toBeTruthy()
  expect(commandRegistry.get('staff.leave-requests.accept')).toBeTruthy()
  expect(commandRegistry.get('staff.leave-requests.reject')).toBeTruthy()
  expect(employeeCan('messages.compose')).toBe(true)
  expect(employeeCan('messages.actions')).toBe(true)
  expect(employeeCan('staff.leave_requests.send')).toBe(true)
  expect(employeeCan('staff.leave_requests.manage')).toBe(false)
})

describe('message actions cannot approve or reject leave without leave management', () => {
  it('does not approve the caller’s own pending leave request from a composed action', async () => {
    const store = createStore(EMPLOYEE_GRANTS)
    const ownRequest = createLeaveRequest({ memberId: OWN_MEMBER_ID, submittedByUserId: EMPLOYEE_USER_ID })
    store.leaveRequests.push(ownRequest)
    const message = store.addMessage({
      actionData: {
        actions: [
          {
            id: 'approve',
            label: 'Approve',
            commandId: 'staff.leave-requests.accept',
          },
        ],
      },
    })

    await store.executeAction(message.id, 'approve', {
      id: ownRequest.id,
      decisionComment: 'approved from my inbox',
    })

    expectUntouched(ownRequest)
    expect(rulesFor(store.rules, OWN_MEMBER_ID)).toHaveLength(0)
  })

  it('does not approve another person’s pending leave request when the body names its id', async () => {
    const store = createStore(EMPLOYEE_GRANTS)
    const otherRequest = createLeaveRequest({ memberId: OTHER_MEMBER_ID, submittedByUserId: OTHER_USER_ID })
    store.leaveRequests.push(otherRequest)
    const message = store.addMessage({
      actionData: {
        actions: [
          {
            id: 'approve',
            label: 'Approve',
            commandId: 'staff.leave-requests.accept',
          },
        ],
      },
    })

    await store.executeAction(message.id, 'approve', { id: otherRequest.id })

    expectUntouched(otherRequest)
    expect(rulesFor(store.rules, OTHER_MEMBER_ID)).toHaveLength(0)
  })

  it('does not approve the leave request linked as the message source when the body omits the id', async () => {
    const store = createStore(EMPLOYEE_GRANTS)
    const ownRequest = createLeaveRequest({ memberId: OWN_MEMBER_ID, submittedByUserId: EMPLOYEE_USER_ID })
    store.leaveRequests.push(ownRequest)
    const message = store.addMessage({
      sourceEntityId: ownRequest.id,
      actionData: {
        actions: [
          {
            id: 'approve',
            label: 'Approve',
            commandId: 'staff.leave-requests.accept',
          },
        ],
      },
    })

    await store.executeAction(message.id, 'approve', {})

    expectUntouched(ownRequest)
    expect(rulesFor(store.rules, OWN_MEMBER_ID)).toHaveLength(0)
  })

  it('does not reject a pending leave request from a composed action', async () => {
    const store = createStore(EMPLOYEE_GRANTS)
    const otherRequest = createLeaveRequest({ memberId: OTHER_MEMBER_ID, submittedByUserId: OTHER_USER_ID })
    store.leaveRequests.push(otherRequest)
    const message = store.addMessage({
      actionData: {
        actions: [
          {
            id: 'reject',
            label: 'Reject',
            commandId: 'staff.leave-requests.reject',
          },
        ],
      },
    })

    await store.executeAction(message.id, 'reject', {
      id: otherRequest.id,
      decisionComment: 'rejected from my inbox',
    })

    expectUntouched(otherRequest)
    expect(rulesFor(store.rules, OTHER_MEMBER_ID)).toHaveLength(0)
  })

  it('does not approve a leave request named in the body when the message object is a different request', async () => {
    const store = createStore(EMPLOYEE_GRANTS)
    const linkedRequest = createLeaveRequest({ memberId: OWN_MEMBER_ID, submittedByUserId: EMPLOYEE_USER_ID })
    const otherRequest = createLeaveRequest({ memberId: OTHER_MEMBER_ID, submittedByUserId: OTHER_USER_ID })
    store.leaveRequests.push(linkedRequest, otherRequest)
    const objectId = randomUUID()
    const message = store.addMessage({
      objects: [
        {
          id: objectId,
          entityModule: 'staff',
          entityType: 'leave_request',
          entityId: linkedRequest.id,
          actionRequired: true,
          actionType: 'approve',
          actionLabel: 'Approve',
        },
      ],
    })

    await store.executeAction(message.id, buildMessageObjectActionId(objectId, 'approve'), {
      id: otherRequest.id,
    })

    expectUntouched(linkedRequest)
    expectUntouched(otherRequest)
    expect(rulesFor(store.rules, OWN_MEMBER_ID)).toHaveLength(0)
    expect(rulesFor(store.rules, OTHER_MEMBER_ID)).toHaveLength(0)
  })

  it('does not reject the leave request attached to the message object', async () => {
    const store = createStore(EMPLOYEE_GRANTS)
    const linkedRequest = createLeaveRequest({ memberId: OTHER_MEMBER_ID, submittedByUserId: OTHER_USER_ID })
    store.leaveRequests.push(linkedRequest)
    const objectId = randomUUID()
    const message = store.addMessage({
      objects: [
        {
          id: objectId,
          entityModule: 'staff',
          entityType: 'leave_request',
          entityId: linkedRequest.id,
          actionRequired: true,
          actionType: 'reject',
          actionLabel: 'Reject',
        },
      ],
    })

    await store.executeAction(message.id, buildMessageObjectActionId(objectId, 'reject'), {})

    expectUntouched(linkedRequest)
    expect(rulesFor(store.rules, OTHER_MEMBER_ID)).toHaveLength(0)
  })

  it('does not change a leave request that was not the record linked to the message', async () => {
    const store = createStore(LEAVE_MANAGER_GRANTS)
    const linkedRequest = createLeaveRequest({ memberId: OWN_MEMBER_ID, submittedByUserId: EMPLOYEE_USER_ID })
    const otherRequest = createLeaveRequest({ memberId: OTHER_MEMBER_ID, submittedByUserId: OTHER_USER_ID })
    store.leaveRequests.push(linkedRequest, otherRequest)
    const message = store.addMessage({
      sourceEntityId: linkedRequest.id,
      actionData: {
        actions: [
          {
            id: 'approve',
            label: 'Approve',
            commandId: 'staff.leave-requests.accept',
          },
        ],
      },
    })

    await store.executeAction(message.id, 'approve', { id: otherRequest.id })

    expectUntouched(otherRequest)
    expect(rulesFor(store.rules, OTHER_MEMBER_ID)).toHaveLength(0)
  })
})
